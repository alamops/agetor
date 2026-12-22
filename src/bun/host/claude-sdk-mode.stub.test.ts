// `claude-sdk` mode end to end: a real host (startHost), the REAL Agent SDK, and the Claude stub as `claude`
// (src/bun/fixtures/claude/claude-stub.ts; markers and environment are documented in its header).
// docs/plans/agent-host-claude-sdk.md §3.1, §3.4, §3.6, §7.4, P10, P19, F3-F8, F13, F31, F32.
// POSIX-only: the stub is a script.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotTestEnv, rmTestRoot } from "../test-data-dir.ts";

const ROOT = mkdtempSync(path.join(tmpdir(), "csdk-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR", "CLAUDE_AGENT_SDK_VERSION", "NoDefaultCurrentDirectoryInExePath"]);
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");

const { startClaudeCase, stubPid, transcriptFile } = await import("./claude-sdk-test-util.ts");
const { STUB_MARKERS, STUB_PLAN_TEXT, STUB_QUESTION, readTranscript } = await import("../fixtures/claude/index.ts");
const { waitUntil } = await import("./host-test-util.ts");
const { pidAlive } = await import("./host-test-util.ts");

afterAll(() => {
  rmTestRoot(ROOT, path.join(ROOT, "data"));
  restoreEnv();
});

const t = test.skipIf(AGETOR_WINDOWS_SKIP);
const uuid = () => crypto.randomUUID();
type Case = Awaited<ReturnType<typeof startClaudeCase>>;

const turns = (c: Case) => c.of("turn");
const waitTurns = (c: Case, n: number, ms = 12_000) => waitUntil(() => turns(c).length >= n && turns(c), ms, `${n} turn record(s)`);
/** The host's own record that Claude read `msg`. The stub logs a line before it writes it, so its log can be ahead of the host, and a Stop
 *  sent in that gap rightly finds the message still unread and does not interrupt. */
const waitRead = (c: Case, msg: string, ms = 12_000) =>
  waitUntil(() => c.sdkEvents("read").some((e) => (e.msgs as string[]).includes(msg)), ms, `the host to see ${msg} read`);
const waitSdk = (c: Case, ev: string, ms = 12_000) => waitUntil(() => c.sdkEvents(ev)[0], ms, `sdk ${ev}`);

/** The user lines of a session file whose text mentions `needle`. */
function transcriptMentions(c: Case, sessionId: string, needle: string): number {
  const file = transcriptFile(c, sessionId);
  return existsSync(file) ? readTranscript(file).filter((l) => JSON.stringify(l).includes(needle)).length : 0;
}

describe("a prompt is a turn", () => {
  t("the first prompt: cmd, starting, spawned, launched {agent}, session, turn {uuids: [our id]}", async () => {
    const msg = uuid();
    const c = await startClaudeCase({ root: ROOT, name: "first", first: { msg, text: "hello there" } });
    await waitTurns(c, 1);
    const kinds = c.records().map((r) => r.k);
    expect(kinds.slice(0, 4)).toEqual(["cmd", "starting", "spawned", "launched"]);
    expect(c.records()[0]).toMatchObject({ k: "cmd", id: msg, type: "prompt" });
    expect(c.of("launched")[0]!.agent.pid).toBe(stubPid(c)!); // the process-tree identity of claude itself
    expect(c.of("session").map((s) => s.id)).toEqual([c.sessionId]);
    expect(turns(c)).toEqual([expect.objectContaining({ uuids: [msg], ok: true })]);
    expect(turns(c)[0]!.error).toBeUndefined();
    expect(turns(c)[0]!.origin).toBeUndefined();
    expect(c.sdkEvents("model")[0]).toMatchObject({ model: "claude-haiku-stub" });
    expect(c.sdkEvents("mode")[0]).toMatchObject({ mode: "default" }); // `ask` is passed as `default`
    await c.stop();
  });

  t("a later prompt over the socket: msg is the SDK uuid, so the turn names it (P10)", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "later" });
    const a = uuid();
    await c.send("prompt", { msg: a, text: "one" });
    await waitTurns(c, 1);
    const b = uuid();
    await c.send("prompt", { msg: b, text: "two" });
    await waitTurns(c, 2);
    expect(turns(c).map((x) => x.uuids)).toEqual([[a], [b]]);
    expect(c.stubIn().filter((m) => m.type === "user").map((m) => m.uuid)).toEqual([a, b]);
    await c.stop();
  });

  t("a message sent during a turn folds into it: ONE turn record naming both ids (F5)", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "fold" });
    const a = uuid();
    const b = uuid();
    await c.send("prompt", { msg: a, text: `work ${STUB_MARKERS.sleep(700)}` });
    await waitSdk(c, "state");
    await c.send("prompt", { msg: b, text: "and also this" }); // default priority
    await waitTurns(c, 1);
    await waitUntil(() => c.stubOut().filter((m) => m.type === "result").length >= 1);
    await new Promise((r) => setTimeout(r, 300));
    expect(turns(c)).toHaveLength(1);
    expect(turns(c)[0]!.uuids).toEqual([a, b]);
    await c.stop();
  });

  t("the same id sent again is ignored by claude: no second turn record (F4)", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "dup" });
    const a = uuid();
    await c.send("prompt", { msg: a, text: "only once" });
    await waitTurns(c, 1);
    await c.send("prompt", { msg: a, text: "only once" });
    const b = uuid();
    await c.send("prompt", { msg: b, text: "a different one" });
    await waitTurns(c, 2);
    await new Promise((r) => setTimeout(r, 200));
    expect(turns(c).map((x) => x.uuids)).toEqual([[a], [b]]);
    // both copies reached claude: the dedupe is claude's
    expect(c.stubIn().filter((m) => m.uuid === a)).toHaveLength(2);
    await c.stop();
  });

  t("a prompt with no `msg` is refused with an err record and never sent", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "nomsg" });
    await c.send("prompt", { text: "no id" });
    const err = await waitUntil(() => c.errs().find((r) => r.line.includes("needs `msg`")));
    expect(err).toBeTruthy();
    expect(c.stubIn().filter((m) => m.type === "user")).toHaveLength(0);
    await c.stop();
  });

  t("an unknown /command goes to Claude as text and costs a turn (F9)", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "slash" });
    const a = uuid();
    await c.send("prompt", { msg: a, text: "/nonsense now" });
    await waitTurns(c, 1);
    expect(turns(c)[0]).toMatchObject({ uuids: [a], ok: true });
    expect(c.stubIn().find((m) => m.uuid === a)).toBeTruthy();
    await c.stop();
  });
});

describe("failures are turns with an error, never successes (F32)", () => {
  t("a `success` result with is_error: ok false, with Claude's error text", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "apierr" });
    const a = uuid();
    await c.send("prompt", { msg: a, text: STUB_MARKERS.error });
    await waitTurns(c, 1);
    expect(turns(c)[0]).toMatchObject({ uuids: [a], ok: false });
    expect(turns(c)[0]!.error).toContain("API Error: 500");
    await c.stop();
  });

  t("a limit: the rate_limit_event is recorded and the turn names the limit", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "limit" });
    await c.send("prompt", { msg: uuid(), text: STUB_MARKERS.limit });
    await waitTurns(c, 1);
    expect(c.sdkEvents("limit")[0]).toMatchObject({ status: "rejected" });
    expect(turns(c)[0]).toMatchObject({ ok: false });
    expect(turns(c)[0]!.error).toContain("hit your limit");
    await c.stop();
  });

  t("a warning rate_limit_event is an sdk record", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "ratewarn" });
    await c.send("prompt", { msg: uuid(), text: STUB_MARKERS.rateWarn });
    await waitTurns(c, 1);
    expect(c.sdkEvents("limit").map((e) => e.status)).toEqual(["allowed_warning"]);
    await c.stop();
  });

  t("a background task's follow-up turn carries origin task-notification and none of our ids", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "bgturn" });
    const a = uuid();
    await c.send("prompt", { msg: a, text: STUB_MARKERS.bg(300) });
    await waitTurns(c, 2);
    expect(turns(c)[0]).toMatchObject({ uuids: [a], ok: true });
    expect(turns(c)[1]).toMatchObject({ uuids: [], ok: true, origin: "task-notification" });
    const tasks = c.sdkEvents("tasks");
    expect(tasks[0]!.tasks).toEqual([expect.objectContaining({ taskType: "local_bash" })]);
    expect(tasks.at(-1)!.tasks).toEqual([]);
    expect(c.sdkEvents("task").map((e) => e.status)).toContain("started");
    await c.stop();
  });

  t("a wake-up turn has no origin and none of our ids (F15)", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "wake" });
    await c.send("prompt", { msg: uuid(), text: STUB_MARKERS.wakeup(200) });
    await waitTurns(c, 2);
    expect(turns(c)[1]).toMatchObject({ uuids: [], ok: true });
    expect(turns(c)[1]!.origin).toBeUndefined();
    await c.stop();
  });
});

describe("questions, plans and permissions wait for the user, with no timeout", () => {
  t("a question: ask record, still open long after, then the answer with a note reaches Claude (F7)", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "ask" });
    const a = uuid();
    await c.send("prompt", { msg: a, text: `pick ${STUB_MARKERS.ask}` });
    const ask = await waitUntil(() => c.of("ask")[0]);
    expect(ask.kind).toBe("question");
    expect((ask.payload as { toolName: string; input: { questions: Array<{ question: string }> } }).input.questions[0]!.question).toBe(STUB_QUESTION);
    await new Promise((r) => setTimeout(r, 1200));
    expect(c.of("answered")).toHaveLength(0);
    expect(turns(c)).toHaveLength(0);
    expect(c.sdkEvents("state").at(-1)).toMatchObject({ state: "requires_action" });
    await c.send("answer", { req: ask.req, value: { answers: { [STUB_QUESTION]: "Red" }, annotations: { [STUB_QUESTION]: { notes: "darker please" } } } });
    await waitTurns(c, 1);
    expect(c.of("answered")).toEqual([expect.objectContaining({ req: ask.req, outcome: "answered" })]);
    expect(turns(c)[0]).toMatchObject({ uuids: [a], ok: true });
    expect(JSON.stringify(c.stubOut())).toContain('user notes: darker please');
    await c.stop();
  });

  t("an answer for a request that is gone is acknowledged and ignored", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "gone" });
    await c.send("answer", { req: "no-such-request", value: { decision: "allow" } });
    await c.send("prompt", { msg: uuid(), text: "still fine" });
    await waitTurns(c, 1);
    expect(c.of("answered")).toHaveLength(0);
    expect(c.errs()).toHaveLength(0);
    await c.stop();
  });

  t("an answer that does not fit the request leaves it open (an err record, no `answered`)", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "badanswer" });
    await c.send("prompt", { msg: uuid(), text: STUB_MARKERS.ask });
    const ask = await waitUntil(() => c.of("ask")[0]);
    await c.send("answer", { req: ask.req, value: { decision: "allow" } });
    await waitUntil(() => c.errs().find((r) => r.line.includes("does not fit")));
    expect(c.of("answered")).toHaveLength(0);
    await c.send("answer", { req: ask.req, value: { answers: { [STUB_QUESTION]: "Blue" } } });
    await waitTurns(c, 1);
    await c.stop();
  });

  t("a plan: ExitPlanMode approved with a mode switches the session mode (F6)", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "plan", mode: "plan" });
    await c.send("prompt", { msg: uuid(), text: STUB_MARKERS.plan });
    const ask = await waitUntil(() => c.of("ask")[0]);
    expect(ask.kind).toBe("plan");
    expect((ask.payload as { input: { plan: string } }).input.plan).toBe(STUB_PLAN_TEXT);
    await c.send("answer", { req: ask.req, value: { decision: "approve", mode: "acceptEdits" } });
    await waitTurns(c, 1);
    expect(c.of("answered")[0]).toMatchObject({ outcome: "approve:acceptEdits" });
    expect(JSON.stringify(c.stubOut())).toContain("User has approved your plan");
    await c.send("prompt", { msg: uuid(), text: "now build" });
    await waitTurns(c, 2);
    expect(c.sdkEvents("mode").map((e) => e.mode)).toEqual(["plan", "acceptEdits"]);
    await c.stop();
  });

  t("a plan refused: Claude Code's own rejection sentence, the turn ends", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "plandeny", mode: "plan" });
    await c.send("prompt", { msg: uuid(), text: STUB_MARKERS.plan });
    const ask = await waitUntil(() => c.of("ask")[0]);
    await c.send("answer", { req: ask.req, value: { decision: "deny", message: "use a smaller change", interrupt: false } });
    await waitTurns(c, 1);
    expect(c.of("answered")[0]).toMatchObject({ outcome: "deny" });
    expect(JSON.stringify(c.stubOut())).toContain("use a smaller change");
    await c.stop();
  });

  t("a permission: allow runs the tool; deny ends the turn", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "perm", mode: "ask" });
    await c.send("prompt", { msg: uuid(), text: STUB_MARKERS.perm });
    const ask = await waitUntil(() => c.of("ask")[0]);
    expect(ask).toMatchObject({ kind: "permission" });
    expect((ask.payload as { toolName: string; input: { command: string } }).toolName).toBe("Bash");
    await c.send("answer", { req: ask.req, value: { decision: "allow" } });
    await waitTurns(c, 1);
    expect(turns(c)[0]!.ok).toBe(true);
    expect(c.of("answered")[0]).toMatchObject({ outcome: "allow" });

    await c.send("prompt", { msg: uuid(), text: STUB_MARKERS.perm });
    await waitUntil(() => c.of("ask").length >= 2);
    await c.send("answer", { req: c.of("ask")[1]!.req, value: { decision: "deny" } });
    await waitTurns(c, 2);
    expect(c.of("answered")[1]).toMatchObject({ outcome: "deny" });
    expect(turns(c)[1]!.ok).toBe(false); // interrupt: the turn ended
    await c.stop();
  });

  t("in bypass nothing is asked", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "bypass", mode: "bypass" });
    await c.send("prompt", { msg: uuid(), text: STUB_MARKERS.perm });
    await waitTurns(c, 1);
    expect(c.of("ask")).toHaveLength(0);
    expect(c.sdkEvents("mode")[0]).toMatchObject({ mode: "bypassPermissions" });
    const argv = c.stubLog().find((x) => x.dir === "argv");
    expect(argv && argv.dir === "argv" && argv.argv.join(" ")).toContain("--allow-dangerously-skip-permissions");
    await c.stop();
  });

  t("Stop with a question open: the card is withdrawn (ask-gone) and the session ends", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "askstop" });
    await c.send("prompt", { msg: uuid(), text: STUB_MARKERS.ask });
    const ask = await waitUntil(() => c.of("ask")[0]);
    await c.send("stop");
    await c.host.done;
    expect(c.of("ask-gone")).toEqual([expect.objectContaining({ req: ask.req })]);
    expect(c.of("exit")).toHaveLength(1);
  });
});

describe("live changes", () => {
  t("set-mode, set-model and set-effort reach Claude and are recorded", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "live", mode: "ask" });
    await c.send("prompt", { msg: uuid(), text: "hi" });
    await waitTurns(c, 1);
    await c.send("set-mode", { value: "acceptEdits" });
    await c.send("set-model", { value: "claude-other" });
    await c.send("set-effort", { value: "high" });
    await waitUntil(() => c.sdkEvents("effort")[0]);
    const subtypes = c.stubIn().filter((m) => m.type === "control_request").map((m) => (m.request as { subtype: string; mode?: string; model?: string }));
    expect(subtypes).toContainEqual(expect.objectContaining({ subtype: "set_permission_mode", mode: "acceptEdits" }));
    expect(subtypes).toContainEqual(expect.objectContaining({ subtype: "set_model", model: "claude-other" }));
    expect(subtypes).toContainEqual(expect.objectContaining({ subtype: "apply_flag_settings" }));
    expect(c.sdkEvents("mode").at(-1)).toMatchObject({ mode: "acceptEdits" });
    expect(c.sdkEvents("model").at(-1)).toMatchObject({ model: "claude-other" });
    expect(c.sdkEvents("effort")[0]).toMatchObject({ effort: "high" });
    await c.stop();
  });

  t("bypass cannot be switched into by a session that was not launched in it", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "nobypass", mode: "ask" });
    await c.send("prompt", { msg: uuid(), text: "hi" });
    await waitTurns(c, 1);
    await c.send("set-mode", { value: "bypass" });
    await waitUntil(() => c.errs().find((r) => r.line.includes("next session")));
    expect(c.stubIn().some((m) => m.type === "control_request" && (m.request as { subtype: string; mode?: string }).subtype === "set_permission_mode" && (m.request as { mode?: string }).mode === "bypassPermissions")).toBe(false);
    await c.stop();
  });

  t("stdin-line is not used by this mode: an err record", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "stdinline" });
    await c.send("stdin-line", { line: "{}" });
    await waitUntil(() => c.errs().find((r) => r.line.includes("ignores the command stdin-line")));
    await c.stop();
  });

  t("/clear moves the conversation to a new session id: `session` is recorded for each (F8)", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "clear" });
    await c.send("prompt", { msg: uuid(), text: "before" });
    await waitTurns(c, 1);
    const clear = uuid();
    await c.send("prompt", { msg: clear, text: "/clear" });
    await waitTurns(c, 2);
    const sessions = c.of("session").map((s) => s.id);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toBe(c.sessionId);
    expect(sessions[1]).not.toBe(c.sessionId);
    expect(turns(c)[1]).toMatchObject({ uuids: [clear], ok: true });
    await c.send("prompt", { msg: uuid(), text: "after" });
    await waitTurns(c, 3);
    expect(c.of("session")).toHaveLength(2); // no duplicate for the same id
    await c.stop();
  });
});

describe("resume (F3) and the idle rule", () => {
  t("a stopped conversation resumes in a new host: same session id, same file", async () => {
    const a = await startClaudeCase({ root: ROOT, name: "resume" });
    await a.send("prompt", { msg: uuid(), text: "remember the code word ORCHID" });
    await waitTurns(a, 1);
    await a.stop();
    const b = await startClaudeCase({ root: ROOT, name: "resume", dirs: a.dirs, session: { id: a.sessionId, resume: true } });
    await b.send("prompt", { msg: uuid(), text: "what was it" });
    await waitTurns(b, 1);
    expect(b.of("session").map((s) => s.id)).toEqual([a.sessionId]);
    expect(turns(b)[0]!.ok).toBe(true);
    expect(transcriptMentions(b, a.sessionId, "ORCHID")).toBeGreaterThan(0);
    expect(readTranscript(transcriptFile(b, a.sessionId)).filter((l) => l.type === "user" && typeof (l.message as { content: unknown }).content === "string")).toHaveLength(2);
    await b.stop();
  });

  t("a message id sent again is ignored by claude (no result): it does not keep the host busy, so the host still goes idle", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "dupidle", launch: { idleMs: 700 } });
    const m = uuid();
    await c.send("prompt", { msg: m, text: "first life" });
    await waitTurns(c, 1);
    await c.send("prompt", { msg: m, text: "first life" }); // F4: no turn, only `idle`
    await c.host.done; // the idle rule ended it: isBusy() went false although the id never got a result
    expect(turns(c)).toHaveLength(1);
    expect(c.of("exit")).toHaveLength(1);
    expect(c.of("exit")[0]!.error).toBeUndefined();
  });

  t("an idle host exits by itself after idleMs, with a clean exit record", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "idle", launch: { idleMs: 500 } });
    await c.send("prompt", { msg: uuid(), text: "quick" });
    await waitTurns(c, 1);
    const started = Date.now();
    await c.host.done;
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
    expect(c.of("exit")).toHaveLength(1);
    expect(c.of("exit")[0]!.error).toBeUndefined();
  });

  t("a host with an open question is never idle", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "idleask", launch: { idleMs: 300 } });
    await c.send("prompt", { msg: uuid(), text: STUB_MARKERS.ask });
    await waitUntil(() => c.of("ask")[0]);
    await new Promise((r) => setTimeout(r, 1200));
    expect(c.of("exit")).toHaveLength(0);
    await c.stop();
  });

  t("a host with a listed background task is never idle; the task ends, then it is", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "idlebg", launch: { idleMs: 300 } });
    await c.send("prompt", { msg: uuid(), text: STUB_MARKERS.bg(1500) });
    await waitTurns(c, 1);
    await new Promise((r) => setTimeout(r, 800)); // past idleMs, task still listed
    expect(c.of("exit")).toHaveLength(0);
    await waitTurns(c, 2, 8000); // the notification turn
    await c.host.done;
    expect(c.of("exit")).toHaveLength(1);
  });
});

describe("the process ends (F31)", () => {
  t("a crash mid-turn: exit {code 1} with the stderr tail and the SDK's error; no turn record", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "crash" });
    await c.send("prompt", { msg: uuid(), text: STUB_MARKERS.crash });
    await c.host.done;
    const exit = c.of("exit")[0]!;
    expect(exit.code).toBe(1);
    expect(exit.stderr).toContain("claude stub: crashed on purpose");
    expect(exit.error).toMatch(/exited with code 1/);
    expect(turns(c)).toHaveLength(0);
  });

  t("an exit code of 0 in the middle of a turn is recorded as it is, flagged as cut short, with no turn", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "exit0" });
    await c.send("prompt", { msg: uuid(), text: STUB_MARKERS.exit0 });
    await c.host.done;
    const exit = c.of("exit")[0]!;
    expect(exit.code).toBe(0);
    expect(exit.error).toBe("the conversation ended before its turn finished");
    expect(turns(c)).toHaveLength(0);
  });

  t("a resume of a conversation that has no file: claude's own error is on the exit record", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "nofile", session: { id: uuid(), resume: true }, first: { msg: uuid(), text: "hi" } });
    await c.host.done;
    const exit = c.of("exit")[0]!;
    expect(exit.code).toBe(1);
    expect(exit.stderr?.join("\n")).toContain("No conversation found");
    expect(turns(c)).toHaveLength(0);
  });

  t("claude that cannot be started: a `fail` record, not an exit", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "nobin", claude: { claudeBin: path.join(ROOT, "no-such-claude") } });
    await c.host.done;
    expect(c.of("fail")).toHaveLength(1);
    expect(c.of("exit")).toHaveLength(0);
  });
});

describe("Stop follows P19, one test for each of its three cases", () => {
  const HANG = `long ${STUB_MARKERS.hang}`;

  /** A hanging turn that Claude has read, and a second message still unread (the stub holds it for READ_DELAY_MS, F13). */
  async function hangWithUnread(version: string | null) {
    const c = await startClaudeCase({ root: ROOT, name: "stop", claudeVersion: version, stub: { readDelayMs: 900 } });
    const m1 = uuid();
    await c.send("prompt", { msg: m1, text: HANG });
    await waitRead(c, m1);
    const m2 = uuid();
    await c.send("prompt", { msg: m2, text: "SECOND-MSG-TEXT" });
    return { c, m1, m2 };
  }

  const interrupts = (c: Case) => c.stubIn().filter((m) => m.type === "control_request" && (m.request as { subtype: string }).subtype === "interrupt").map((m) => m.request as { subtype: string; cancel_queued?: boolean });
  const stopEvent = (c: Case) => c.sdkEvents("stop")[0] as unknown as { reason: string; interrupt: string; tasksStopped: string[]; unread: string[] };

  async function resumeAndCheckNotRun(c: Case, m2: string) {
    // the next message resumes the conversation; the unread message did not run, in the first session or after
    const next = await startClaudeCase({ root: ROOT, name: "stopresume", dirs: c.dirs, session: { id: c.sessionId, resume: true } });
    await next.send("prompt", { msg: uuid(), text: "continue please" });
    await waitTurns(next, 1);
    expect(transcriptMentions(next, c.sessionId, "SECOND-MSG-TEXT")).toBe(0);
    // the same id is safe to send again (the core puts it in the tray, or sends it by itself)
    await next.send("prompt", { msg: m2, text: "SECOND-MSG-TEXT" });
    await waitTurns(next, 2);
    expect(turns(next)[1]!.uuids).toEqual([m2]);
    await next.stop();
  }

  t("case 1, claude 2.1.339 or newer: interrupt({cancelQueued: true}), then close; the unread message is returned and never runs", async () => {
    const { c, m2 } = await hangWithUnread("2.1.339");
    await c.send("stop");
    await c.host.done;
    expect(interrupts(c)).toEqual([expect.objectContaining({ cancel_queued: true })]);
    expect(stopEvent(c)).toMatchObject({ reason: "stop", interrupt: "cancel-queued", unread: [m2] });
    expect(c.of("exit")).toHaveLength(1);
    expect(pidAlive(stubPid(c)!)).toBe(false);
    await resumeAndCheckNotRun(c, m2);
  });

  for (const version of [null, "2.1.338"]) {
    t(`case 2, claude ${version ?? "of unknown version"} with nothing unread: a plain interrupt(), then close`, async () => {
      const c = await startClaudeCase({ root: ROOT, name: "stop2", claudeVersion: version });
      const msg = uuid();
      await c.send("prompt", { msg, text: HANG });
      await waitRead(c, msg);
      await c.send("stop");
      await c.host.done;
      expect(interrupts(c)).toEqual([{ subtype: "interrupt" }]); // no cancel_queued
      expect(stopEvent(c)).toMatchObject({ interrupt: "plain", unread: [] });
      // the interrupted turn's result got recorded before the session closed
      expect(turns(c)).toEqual([expect.objectContaining({ ok: false })]);
      expect(pidAlive(stubPid(c)!)).toBe(false);
    });

    t(`case 3, claude ${version ?? "of unknown version"} with an unread message: closed WITHOUT interrupting, the message returned and never run`, async () => {
      const { c, m2 } = await hangWithUnread(version);
      await c.send("stop");
      await c.host.done;
      expect(interrupts(c)).toEqual([]); // an interrupt would not have kept it from running (F13)
      expect(stopEvent(c)).toMatchObject({ reason: "stop", interrupt: "none", unread: [m2] });
      expect(pidAlive(stubPid(c)!)).toBe(false);
      await resumeAndCheckNotRun(c, m2);
    });
  }

  t("the interrupt command ends the session the same way as stop", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "intr", claudeVersion: "2.1.339" });
    const msg = uuid();
    await c.send("prompt", { msg, text: HANG });
    await waitRead(c, msg);
    await c.send("interrupt");
    await c.host.done;
    expect(stopEvent(c)).toMatchObject({ reason: "interrupt", interrupt: "cancel-queued" });
    expect(c.of("exit")).toHaveLength(1);
  });

  t("each listed background task is stopped first", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "stoptasks", claudeVersion: "2.1.339" });
    await c.send("prompt", { msg: uuid(), text: STUB_MARKERS.bg(60_000) });
    await waitTurns(c, 1);
    const taskId = (c.sdkEvents("tasks")[0]!.tasks as Array<{ taskId: string }>)[0]!.taskId;
    await c.send("stop");
    await c.host.done;
    const stops = c.stubIn().filter((m) => m.type === "control_request" && (m.request as { subtype: string }).subtype === "stop_task");
    expect(stops.map((m) => (m.request as { task_id: string }).task_id)).toEqual([taskId]);
    expect(stopEvent(c)).toMatchObject({ tasksStopped: [taskId] });
    // the stop_task request went to claude before the session ended
    const order = c.stubLog().filter((e) => e.dir === "in").map((e) => (e.dir === "in" ? e.line : ""));
    expect(order.findIndex((l) => l.includes("stop_task"))).toBeGreaterThan(-1);
    expect(order.findIndex((l) => l.includes("stop_task"))).toBeLessThan(order.length);
  });

  t("stop-task ends one item and the turn goes on", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "stoptask1" });
    await c.send("prompt", { msg: uuid(), text: STUB_MARKERS.bg(60_000) });
    await waitTurns(c, 1);
    await c.send("stop-task", { taskId: "t-123" });
    await waitUntil(() => c.stubIn().some((m) => m.type === "control_request" && (m.request as { subtype: string; task_id?: string }).subtype === "stop_task" && (m.request as { task_id?: string }).task_id === "t-123"));
    expect(c.of("exit")).toHaveLength(0);
    expect(c.sdkEvents("stop")).toHaveLength(0);
    await c.stop();
  });

  t("a launch cut off while it is still starting ends cleanly", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "startstop", first: { msg: uuid(), text: "hi" } });
    await c.send("stop");
    await c.host.done;
    expect(c.of("exit").length + c.of("fail").length).toBe(1);
    expect(c.of("exit")[0]?.error ?? "").not.toMatch(/before its turn finished/); // we ended it ourselves
  });
});

describe("pasted images", () => {
  t("a readable image is attached as a block and its path stays in the text; one that cannot be read changes nothing", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "img" });
    const png = path.join(c.dirs.root, "pasted.png");
    const { writeFileSync, symlinkSync } = await import("node:fs");
    writeFileSync(png, Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
    const link = path.join(c.dirs.root, "link.png");
    symlinkSync(png, link);
    const a = uuid();
    await c.send("prompt", { msg: a, text: `look at ${png}`, images: [png, link, path.join(c.dirs.root, "missing.png")] });
    await waitTurns(c, 1);
    const sent = c.stubIn().find((m) => m.uuid === a)!;
    const content = (sent.message as { content: Array<{ type: string; text?: string; source?: { media_type: string } }> }).content;
    expect(content[0]).toMatchObject({ type: "text", text: `look at ${png}` });
    expect(content.filter((b) => b.type === "image")).toHaveLength(1); // the link and the missing file were not attached
    expect(content[1]!.source!.media_type).toBe("image/png");
    expect(c.errs().filter((r) => r.line.includes("could not be attached"))).toHaveLength(2);
    expect(turns(c)[0]).toMatchObject({ ok: true, uuids: [a] });
    expect(JSON.stringify(c.records())).not.toContain(png); // no path in the log
    await c.stop();
  });

  t("the first prompt's images ride in the launch", async () => {
    const root = mkdtempSync(path.join(ROOT, "fi-"));
    const { writeFileSync } = await import("node:fs");
    const png = path.join(root, "first.png");
    writeFileSync(png, Buffer.from("ffd8ffe000104a464946", "hex"));
    const a = uuid();
    const c = await startClaudeCase({ root: ROOT, name: "firstimg", first: { msg: a, text: `see ${png}` }, build: { firstImages: [png] } });
    await waitTurns(c, 1);
    const content = (c.stubIn().find((m) => m.uuid === a)!.message as { content: Array<{ type: string; source?: { media_type: string } }> }).content;
    expect(content.map((b) => b.type)).toEqual(["text", "image"]);
    expect(content[1]!.source!.media_type).toBe("image/jpeg");
    await c.stop();
  });
});

describe("the options claude really receives", () => {
  t("argv: stream-json, the mode, the model, the session id, extra dirs, mcp-config and allowed tools, settings, setting sources, no --bare", async () => {
    const c = await startClaudeCase({
      root: ROOT,
      name: "argv",
      mode: "acceptEdits",
      build: {
        effort: "high",
        extraDirectories: ["/extra/one", "/extra/two"],
        pipelineMcp: { configPath: "/p/mcp.json", allowedTools: ["mcp__pipeline__delegate", "mcp__pipeline__helper_status"] },
        fast: true,
        claudeArgs: "--max-turns 3",
      },
    });
    await c.send("prompt", { msg: uuid(), text: "hi" });
    await waitTurns(c, 1);
    const argvEntry = c.stubLog().find((x) => x.dir === "argv");
    const argv = argvEntry && argvEntry.dir === "argv" ? argvEntry.argv : [];
    // the SDK writes its own options as `--flag=value` and passes extraArgs as two words
    const val = (flag: string) => {
      const eq = argv.find((a) => a.startsWith(`${flag}=`));
      return eq !== undefined ? eq.slice(flag.length + 1) : argv[argv.indexOf(flag) + 1];
    };
    expect(argv).toContain("--output-format");
    expect(val("--output-format")).toBe("stream-json");
    expect(val("--input-format")).toBe("stream-json");
    expect(val("--permission-mode")).toBe("acceptEdits");
    expect(val("--model")).toBe("claude-haiku-stub");
    expect(val("--effort")).toBe("high");
    expect(val("--session-id")).toBe(c.sessionId);
    expect(argv).not.toContain("--resume");
    expect(argv).toContain("--add-dir=/extra/one");
    expect(argv).toContain("--add-dir=/extra/two");
    expect(val("--mcp-config")).toBe("/p/mcp.json");
    expect(val("--allowedTools")).toBe("mcp__pipeline__delegate,mcp__pipeline__helper_status");
    expect(val("--max-turns")).toBe("3");
    expect(val("--setting-sources")).toBe("user,project,local");
    expect(argv).not.toContain("--bare");
    expect(argv).not.toContain("--allow-dangerously-skip-permissions"); // not launched in bypass
    const settings = argv.find((a) => a.includes("fastMode"));
    expect(JSON.parse(settings!)).toEqual({ fastMode: true, env: { BASH_DEFAULT_TIMEOUT_MS: "2147483647", BASH_MAX_TIMEOUT_MS: "2147483647" } });
    await c.stop();
  });

  t("with no CLAUDE_CONFIG_DIR pin the key is deleted from claude's environment (the stub refuses to run without one: the exit record shows it)", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "env", envExtra: { KEEP_ME: "1", CLAUDE_CODE_EFFORT_LEVEL: "low" }, build: { configDir: null, effort: "high" }, first: { msg: uuid(), text: "hi" } });
    await c.host.done;
    const argv = c.stubLog().find((x) => x.dir === "argv");
    expect(argv && argv.dir === "argv" ? argv.configDir : "x").toBeNull(); // the pin in launch.env was removed by unsetEnv
    expect(argv && argv.dir === "argv" ? argv.argv : []).toContain("--effort=high");
    const exit = c.of("exit")[0]!;
    expect(exit.code).toBe(2);
    expect(exit.stderr).toEqual(["claude stub: CLAUDE_CONFIG_DIR is not set; refusing to write a transcript into the real ~/.claude"]);
  });
});

describe("host log", () => {
  t("a record is never a message body", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "nobody" });
    await c.send("prompt", { msg: uuid(), text: "SECRET-PROMPT-BODY please" });
    await waitTurns(c, 1);
    expect(JSON.stringify(c.records())).not.toContain("SECRET-PROMPT-BODY");
    expect(JSON.stringify(c.records())).not.toContain("stub reply");
    await c.stop();
  });

  t("the stub files exist where the transcript says (sanity of the harness)", async () => {
    const c = await startClaudeCase({ root: ROOT, name: "sanity" });
    await c.send("prompt", { msg: uuid(), text: "x" });
    await waitTurns(c, 1);
    expect(readFileSync(transcriptFile(c, c.sessionId), "utf8")).toContain("stub reply");
    await c.stop();
  });
});
