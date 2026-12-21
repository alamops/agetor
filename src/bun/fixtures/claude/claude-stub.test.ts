// POSIX-only: the stub is a real child driven over pipes and signalled by pid.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Pin every home the code under test could resolve to, before anything else loads.
const root = mkdtempSync(path.join(tmpdir(), "cstub-test-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
process.env.HOME = path.join(root, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude-config");
process.env.CODEX_HOME = path.join(root, "codex-home");
process.env.AGETOR_DATA_DIR = path.join(root, "data");

import type { ParsedJsonlEvent } from "../../claude-transcript.ts";
import { claudeStubEnv, claudeStubPath, readTranscript, STUB_MARKERS, STUB_PLAN_TEXT, STUB_QUESTION, stubIn, transcriptPath } from "./index.ts";
import { makeStubDirs, quiet, StubProc, STREAM_ARGS, type Msg } from "./claude-stub-test-util.ts";
import { coreSpawnSync } from "../../core-spawn.ts";
import { snapshotTestEnv, rmTestRoot } from "../../test-data-dir.ts";

// The real parser and the real path rule, loaded after the pins above.
const { mapJsonlEventToChunks, isEndOfTurnEvent, taskNotificationContent } = await import("../../claude-transcript.ts");
const { jsonlPathFor } = await import("../../claude-session-path.ts");

afterAll(() => {
  rmTestRoot(root, path.join(root, "data"));
  restoreEnv();
});

let counter = 0;
const dirs = () => makeStubDirs(root, `t${++counter}`);
const t = test.skipIf(AGETOR_WINDOWS_SKIP);

/** The session id the stub announced in its first `system init`. */
async function sessionOf(stub: StubProc): Promise<string> {
  const init = await stub.until((o) => o.find((m) => m.type === "system" && m.subtype === "init"));
  return String(init.session_id);
}

function transcriptOf(d: ReturnType<typeof dirs>, sessionId: string): Msg[] {
  return readTranscript(jsonlPathFor(d.cwd, sessionId, d.configDir));
}

function msgText(m: Msg): string {
  const content = (m.message as Msg).content as string | Array<Msg>;
  if (typeof content === "string") return content;
  return content.map((b) => String(b.text ?? b.content ?? "")).join("");
}

describe("the stub as a process", () => {
  t("prints a claude-looking version and refuses anything but stream-json", () => {
    const v = coreSpawnSync(process.execPath, [claudeStubPath(), "--version"], { encoding: "utf8" });
    expect(String(v.stdout)).toMatch(/^2\.1\.\d+ \(Claude Code\)/);
    const bad = coreSpawnSync(process.execPath, [claudeStubPath(), "-p", "hi"], { encoding: "utf8" });
    expect(bad.status).toBe(2);
    expect(String(bad.stderr)).toContain("stream-json");
  });

  t("answers initialize, then one plain turn: init, tool call, tool result, reply, result", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    const init = await stub.request("initialize");
    expect(init.subtype).toBe("success");
    expect(Array.isArray(init.response?.models)).toBe(true);
    expect(init.response?.pending_permission_requests).toEqual([]);

    const uuid = stub.user("hello");
    const result = await stub.result();
    expect(result.subtype).toBe("success");
    expect(result.is_error).toBe(false);
    expect(result.result).toBe("stub reply: hello");
    expect(result.user_message_uuids).toEqual([uuid]);

    const kinds = stub.out.filter((m) => m.type !== "control_response").map((m) => (typeof m.subtype === "string" ? `${String(m.type)}/${m.subtype}` : String(m.type)));
    expect(kinds).toEqual(["system/init", "assistant", "user", "assistant", "result/success"]);
    expect(await stub.finish()).toBe(0);
  });

  t("writes the transcript under CLAUDE_CONFIG_DIR/projects/<encoded cwd>/<session>.jsonl, nothing under HOME", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    stub.user("hello");
    const sid = await sessionOf(stub);
    await stub.result();
    const file = jsonlPathFor(d.cwd, sid, d.configDir);
    expect(file.startsWith(path.join(d.configDir, "projects"))).toBe(true);
    expect(existsSync(file)).toBe(true);
    const home = path.join(root, "home");
    const underHome = existsSync(home) ? (readdirSync(home, { recursive: true }) as string[]) : [];
    expect(underHome.filter((f) => f.endsWith(".jsonl"))).toEqual([]);
    await stub.finish();
  });

  t("the transcript parses with claude-transcript.ts: the prompt, the reply, one end of turn", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    stub.user("what is up");
    const sid = await sessionOf(stub);
    await stub.result();
    await stub.finish();
    const chunks: Array<{ stream: string; data: string }> = [];
    let ends = 0;
    for (const line of readTranscript(jsonlPathFor(d.cwd, sid, d.configDir))) {
      const r = mapJsonlEventToChunks(JSON.stringify(line), (stream, data) => chunks.push({ stream, data }));
      if (r.endOfTurn) ends += 1;
      expect(typeof line.uuid === "string" || line.type === "permission-mode").toBe(true);
    }
    expect(chunks.find((c) => c.stream === "user")?.data).toBe("what is up");
    expect(chunks.find((c) => c.stream === "tool_use")).toBeTruthy();
    expect(chunks.find((c) => c.stream === "assistant")?.data).toBe("stub reply: what is up");
    expect(ends).toBe(1);
    const last = readTranscript(jsonlPathFor(d.cwd, sid, d.configDir)).filter((l) => l.type === "assistant").at(-1) as ParsedJsonlEvent;
    expect(isEndOfTurnEvent(last)).toBe(true);
  });

  t("CLAUDE_STUB_LOG records the argv, every received line raw, every sent line and the exit", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    stub.control("initialize");
    const uuid = stub.user("logged");
    await stub.result();
    expect(await stub.finish()).toBe(0);
    const log = stub.log();
    const argv = log[0];
    expect(argv?.dir).toBe("argv");
    expect(argv && "argv" in argv ? argv.argv : []).toContain("--input-format");
    const received = stubIn(log);
    expect(received.map((m) => m.type)).toEqual(["control_request", "user"]);
    expect(received[1]?.uuid).toBe(uuid);
    expect(log.some((e) => e.dir === "out")).toBe(true);
    const last = log.at(-1);
    expect(last).toMatchObject({ dir: "exit", code: 0, reason: "stdin-eof" });
  });
});

describe("F3: a session resumes by id, same id, same file", () => {
  t("--resume keeps the session id and appends to the same transcript", async () => {
    const d = dirs();
    const first = new StubProc(d);
    first.user("first turn");
    const sid = await sessionOf(first);
    await first.result();
    await first.finish();
    const file = jsonlPathFor(d.cwd, sid, d.configDir);
    const before = readTranscript(file).length;

    const second = new StubProc(d, { args: [...STREAM_ARGS, "--resume", sid] });
    second.user("second turn");
    expect(await sessionOf(second)).toBe(sid);
    await second.result();
    await second.finish();

    const lines = readTranscript(file);
    expect(lines.length).toBeGreaterThan(before);
    expect(lines.every((l) => l.sessionId === sid || l.type === "permission-mode")).toBe(true);
    const prompts = lines.filter((l) => l.type === "user" && typeof (l.message as Msg).content === "string").map((l) => (l.message as Msg).content);
    expect(prompts).toEqual(["first turn", "second turn"]);
    expect(readdirSync(path.dirname(file))).toEqual([`${sid}.jsonl`]);
  });

  t("--session-id starts a session with that id", async () => {
    const d = dirs();
    const id = crypto.randomUUID();
    const stub = new StubProc(d, { args: [...STREAM_ARGS, "--session-id", id] });
    stub.user("hi");
    expect(await sessionOf(stub)).toBe(id);
    await stub.finish();
  });

  t("--resume of an id with no file exits 1 with claude's error and prints nothing", async () => {
    const d = dirs();
    const stub = new StubProc(d, { args: [...STREAM_ARGS, "--resume", crypto.randomUUID()] });
    expect(await stub.exited).toBe(1);
    expect(stub.stderr).toContain("No conversation found with session ID");
    expect(stub.out).toEqual([]);
  });
});

describe("F4: a message re-sent with the same uuid is ignored and produces no result", () => {
  t("in the same process: no second turn, no result, only idle", async () => {
    const d = dirs();
    const stub = new StubProc(d, { env: { sessionStateEvents: true } });
    const uuid = stub.user("once");
    await stub.result();
    await stub.until((o) => o.filter((m) => m.subtype === "session_state_changed" && m.state === "idle").length >= 1);
    const before = stub.out.length;
    stub.user("once", { uuid });
    const idle = await stub.until((o) => o.slice(before).find((m) => m.subtype === "session_state_changed"));
    expect(idle.state).toBe("idle");
    expect(await quiet(stub)).toBe(true);
    expect(stub.out.slice(before)).toEqual([idle]);
    expect(stub.results()).toHaveLength(1);
    const sid = String(stub.results()[0]!.session_id);
    const users = transcriptOf(d, sid).filter((l) => l.uuid === uuid);
    expect(users).toHaveLength(1);
    await stub.finish();
  });

  t("after a new process resumes the session: the id is known from the transcript", async () => {
    const d = dirs();
    const first = new StubProc(d);
    const uuid = first.user("once");
    const sid = await sessionOf(first);
    await first.result();
    await first.finish();

    const second = new StubProc(d, { args: [...STREAM_ARGS, "--resume", sid], env: { sessionStateEvents: true } });
    second.user("once", { uuid });
    await second.until((o) => o.find((m) => m.subtype === "session_state_changed" && m.state === "idle"));
    expect(await quiet(second)).toBe(true);
    expect(second.results()).toEqual([]);
    expect(second.of("assistant")).toEqual([]);
    // A different id does run.
    second.user("new one");
    expect((await second.result()).result).toBe("stub reply: new one");
    await second.finish();
  });

  t("a message cancelled before it ran may be sent again with the same uuid (it never reached the transcript)", async () => {
    const d = dirs();
    const stub = new StubProc(d, { env: { readDelayMs: 400 } });
    stub.user("long __stub_hang__");
    await stub.until((o) => o.find((m) => m.type === "assistant"));
    const b = stub.user("retry me");
    const r = await stub.request("interrupt", { cancel_queued: true });
    expect(r.response?.cancelled).toEqual([b]);
    stub.user("retry me", { uuid: b });
    await stub.result(2);
    expect(stub.results()[1]?.result).toBe("stub reply: retry me");
    await stub.finish();
  });
});

describe("F5: a default-priority message sent during a turn folds into it", () => {
  t("one result for both, and the transcript records a queued_command with our id in source_uuid", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    const a = stub.user("start __stub_sleep_400__");
    await stub.until((o) => o.find((m) => m.type === "assistant"));
    const b = stub.user("and also this");
    const result = await stub.result();
    expect(await quiet(stub, 250)).toBe(true);
    expect(stub.results()).toHaveLength(1);
    expect(result.user_message_uuids).toEqual([a, b]);
    expect(String(result.result)).toContain("and also this");

    const sid = String(result.session_id);
    const lines = transcriptOf(d, sid);
    const folded = lines.filter((l) => l.type === "attachment" && (l.attachment as Msg).type === "queued_command");
    expect(folded).toHaveLength(1);
    const att = folded[0]!.attachment as Msg;
    expect(att.source_uuid).toBe(b);
    expect(att.prompt).toBe("and also this");
    // The folded message has no user line of its own.
    expect(lines.filter((l) => l.uuid === b)).toEqual([]);
    expect(lines.filter((l) => l.type === "user" && typeof (l.message as Msg).content === "string")).toHaveLength(1);
    await stub.finish();
  });

  t("priority later waits for its own turn and its own result", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    const a = stub.user("first __stub_sleep_300__");
    await stub.until((o) => o.find((m) => m.type === "assistant"));
    const b = stub.user("second", { priority: "later" });
    await stub.result(2);
    expect(stub.results().map((r) => r.user_message_uuids)).toEqual([[a], [b]]);
    await stub.finish();
  });

  t("priority now interrupts the running turn and runs next", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    stub.user("slow __stub_hang__");
    await stub.until((o) => o.find((m) => m.type === "assistant"));
    const b = stub.user("urgent", { priority: "now" });
    await stub.result(2);
    expect(stub.results()[0]).toMatchObject({ subtype: "error_during_execution", is_error: true });
    expect(stub.results()[1]).toMatchObject({ subtype: "success", user_message_uuids: [b] });
    await stub.finish();
  });
});

describe("F6: ExitPlanMode reaches can_use_tool with the plan", () => {
  t("allow with updatedPermissions setMode changes the mode; the result starts with 'User has approved your plan'", async () => {
    const d = dirs();
    const stub = new StubProc(d, { args: [...STREAM_ARGS, "--permission-mode", "plan"] });
    stub.user(`make a plan ${STUB_MARKERS.plan}`);
    const req = await stub.permissionRequest("ExitPlanMode");
    expect((req.request as Msg).input).toEqual({ plan: STUB_PLAN_TEXT });
    expect(String((req.request as Msg).tool_use_id)).toMatch(/^toolu_/);
    stub.answer(req, { behavior: "allow", updatedInput: { plan: STUB_PLAN_TEXT }, updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] });
    const result = await stub.result();
    const toolResult = stub.of("user").map((m) => msgText(m)).find((txt) => txt.includes("approved"));
    expect(toolResult?.startsWith("User has approved your plan")).toBe(true);
    expect(toolResult).toContain(STUB_PLAN_TEXT);

    const sid = String(result.session_id);
    const modeLines = transcriptOf(d, sid).filter((l) => l.type === "permission-mode");
    expect(modeLines.map((l) => l.permissionMode)).toEqual(["acceptEdits"]);
    stub.user("next turn");
    await stub.result(2);
    const inits = stub.of("system", "init");
    expect(inits.map((i) => i.permissionMode)).toEqual(["plan", "acceptEdits"]);
    await stub.finish();
  });

  t("deny returns the rejection text and keeps the mode", async () => {
    const d = dirs();
    const stub = new StubProc(d, { args: [...STREAM_ARGS, "--permission-mode", "plan"] });
    stub.user(`plan ${STUB_MARKERS.plan}`);
    const req = await stub.permissionRequest("ExitPlanMode");
    stub.answer(req, { behavior: "deny", message: "not this plan" });
    await stub.result();
    const toolResult = stub.of("user")[0]!;
    const block = ((toolResult.message as Msg).content as Msg[])[0]!;
    expect(block.is_error).toBe(true);
    expect(String(block.content)).toContain("doesn't want to proceed");
    expect(String(block.content)).toContain("not this plan");
    await stub.finish();
  });
});

describe("F7: an answered question delivers the note", () => {
  t("AskUserQuestion through can_use_tool; annotations[question].notes is in the tool result", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    stub.user(`pick ${STUB_MARKERS.ask}`);
    const req = await stub.permissionRequest("AskUserQuestion");
    const input = (req.request as Msg).input as { questions: Array<{ question: string; options: Array<{ label: string }> }> };
    expect(input.questions[0]?.question).toBe(STUB_QUESTION);
    stub.answer(req, {
      behavior: "allow",
      updatedInput: { ...input, answers: { [STUB_QUESTION]: "Red" }, annotations: { [STUB_QUESTION]: { notes: "use a darker shade" } } },
    });
    const result = await stub.result();
    const toolResult = stub.of("user").map((m) => msgText(m)).find((txt) => txt.startsWith("User has answered"));
    expect(toolResult).toContain(`"${STUB_QUESTION}"="Red"`);
    expect(toolResult).toContain("user notes: use a darker shade");
    expect(String(result.result)).toContain("use a darker shade");
    // The same text is in the transcript, the part the core reads.
    const tool = transcriptOf(d, String(result.session_id)).find((l) => l.type === "user" && Array.isArray((l.message as Msg).content) && msgText(l as Msg).includes("user notes"));
    expect(tool).toBeTruthy();
    await stub.finish();
  });

  t("an answer without a note carries none", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    stub.user(STUB_MARKERS.ask);
    const req = await stub.permissionRequest("AskUserQuestion");
    stub.answer(req, { behavior: "allow", updatedInput: { ...((req.request as Msg).input as Msg), answers: { [STUB_QUESTION]: "Blue" } } });
    await stub.result();
    const toolResult = stub.of("user").map((m) => msgText(m)).find((txt) => txt.startsWith("User has answered"));
    expect(toolResult).toContain(`"${STUB_QUESTION}"="Blue"`);
    expect(toolResult).not.toContain("user notes");
    await stub.finish();
  });

  t("a permission request for Bash is asked, and a deny is the tool result", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    stub.user(STUB_MARKERS.perm);
    const req = await stub.permissionRequest("Bash");
    expect(((req.request as Msg).input as Msg).command).toBe("echo stub");
    stub.answer(req, { behavior: "deny", message: "no shell today" });
    await stub.result();
    const block = ((stub.of("user")[0]!.message as Msg).content as Msg[])[0]!;
    expect(block).toMatchObject({ is_error: true, content: "no shell today" });
    await stub.finish();
  });

  t("in bypassPermissions the same Bash call is not asked", async () => {
    const d = dirs();
    const stub = new StubProc(d, { args: [...STREAM_ARGS, "--permission-mode", "bypassPermissions"] });
    stub.user(STUB_MARKERS.perm);
    await stub.result();
    expect(stub.of("control_request")).toEqual([]);
    await stub.finish();
  });
});

describe("F8: /clear moves to a new session id and a new file", () => {
  t("conversation_reset, then a fresh init with the new id; the next message lands in the new file", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    stub.user("before the clear");
    const oldId = await sessionOf(stub);
    await stub.result();
    const oldFile = jsonlPathFor(d.cwd, oldId, d.configDir);
    const oldLines = readTranscript(oldFile).length;

    const clearUuid = stub.user("/clear");
    const reset = await stub.until((o) => o.find((m) => m.type === "conversation_reset"));
    expect(reset.session_id).toBe(oldId);
    expect(reset.trigger).toBe("clear");
    expect(reset.user_message_uuid).toBe(clearUuid);
    const newId = String(reset.new_conversation_id);
    expect(newId).not.toBe(oldId);
    const init = await stub.until((o) => o.filter((m) => m.type === "system" && m.subtype === "init")[1]);
    expect(init.session_id).toBe(newId);
    await stub.result(2);

    stub.user("after the clear");
    await stub.result(3);
    const newFile = jsonlPathFor(d.cwd, newId, d.configDir);
    expect(newFile).not.toBe(oldFile);
    expect(existsSync(newFile)).toBe(true);
    // Real claude writes the /clear command lines to the session it leaves: two more lines in the old file, none after.
    expect(readTranscript(oldFile)).toHaveLength(oldLines + 2);
    expect(readTranscript(oldFile).at(-1)).toMatchObject({ type: "user" });
    expect(JSON.stringify(readTranscript(oldFile).slice(-2))).toContain("<command-name>/clear</command-name>");
    expect(JSON.stringify(readTranscript(oldFile))).not.toContain("after the clear");
    expect(readTranscript(newFile).some((l) => l.type === "assistant" && msgText(l as Msg) === "stub reply: after the clear")).toBe(true);
    expect(stub.results()[2]?.session_id).toBe(newId);
    await stub.finish();
  });
});

describe("F9: slash commands", () => {
  t("/config answers locally: local output, a result with no turn and no assistant line", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    const uuid = stub.user("/config");
    const result = await stub.result();
    expect(stub.of("assistant")).toEqual([]);
    expect(stub.of("system", "local_command_output")[0]?.content).toBe("stub local output: /config");
    expect(result).toMatchObject({ subtype: "success", num_turns: 0, local_command: "/config", user_message_uuids: [uuid] });
    const lines = transcriptOf(d, String(result.session_id));
    expect(lines.some((l) => l.type === "assistant")).toBe(false);
    expect(lines.some((l) => msgText(l as Msg).includes("<local-command-stdout>stub local output: /config"))).toBe(true);
    await stub.finish();
  });

  t("only /config is local: /cost, /status and /help go to the model as text and cost a turn", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    for (const [i, name] of ["/cost", "/status", "/help"].entries()) {
      stub.user(name);
      const result = await stub.result(i + 1);
      expect(result.result).toBe(`stub reply: ${name}`);
      expect(result.num_turns).toBeGreaterThan(0);
      expect(result.local_command).toBeUndefined();
    }
    expect(stub.of("system", "local_command_output")).toEqual([]);
    await stub.finish();
  });

  t("an unknown /command goes to the model as plain text and costs a turn", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    stub.user("/no-such-command with args");
    const result = await stub.result();
    expect(stub.of("assistant").length).toBeGreaterThan(0);
    expect(result.num_turns).toBeGreaterThan(0);
    expect(result.result).toBe("stub reply: /no-such-command with args");
    const user = transcriptOf(d, String(result.session_id)).find((l) => l.type === "user");
    expect((user!.message as Msg).content).toBe("/no-such-command with args");
    await stub.finish();
  });
});

describe("F13: interrupt, and messages the stub has not run yet", () => {
  t("without cancelQueued a message still queued survives and runs; the interrupt lists it", async () => {
    const d = dirs();
    const stub = new StubProc(d, { env: { readDelayMs: 300 } });
    stub.user("slow __stub_hang__");
    await stub.until((o) => o.find((m) => m.type === "assistant"));
    const b = stub.user("survivor");
    const reply = await stub.request("interrupt");
    expect(reply.subtype).toBe("success");
    expect(reply.response?.still_queued).toEqual([b]);
    expect(reply.response?.cancelled).toBeUndefined();
    await stub.result(2);
    expect(stub.results()[0]).toMatchObject({ subtype: "error_during_execution" });
    expect(stub.results()[1]).toMatchObject({ subtype: "success", user_message_uuids: [b], result: "stub reply: survivor" });
    await stub.finish();
  });

  t("a message already in the queue (a later one) survives an interrupt too", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    stub.user("slow __stub_hang__");
    await stub.until((o) => o.find((m) => m.type === "assistant"));
    const b = stub.user("queued later", { priority: "later" });
    const reply = await stub.request("interrupt");
    expect(reply.response?.still_queued).toEqual([b]);
    await stub.result(2);
    expect(stub.results()[1]?.user_message_uuids).toEqual([b]);
    await stub.finish();
  });

  t("interrupt with cancel_queued cancels it, returns its id in cancelled, and it never runs", async () => {
    const d = dirs();
    const stub = new StubProc(d, { env: { readDelayMs: 300 } });
    stub.user("slow __stub_hang__");
    await stub.until((o) => o.find((m) => m.type === "assistant"));
    const b = stub.user("doomed");
    const reply = await stub.request("interrupt", { cancel_queued: true });
    expect(reply.response?.cancelled).toEqual([b]);
    expect(reply.response?.still_queued).toEqual([]);
    await stub.result();
    expect(stub.results()[0]).toMatchObject({ subtype: "error_during_execution" });
    expect(await quiet(stub, 600)).toBe(true);
    expect(stub.results()).toHaveLength(1);
    const sid = String(stub.results()[0]!.session_id);
    expect(JSON.stringify(transcriptOf(d, sid))).not.toContain("doomed");
    await stub.finish();
  });

  t("an interrupt ends a pending can_use_tool request with a control_cancel_request", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    stub.user(STUB_MARKERS.ask);
    const req = await stub.permissionRequest("AskUserQuestion");
    await stub.request("interrupt");
    const cancel = await stub.until((o) => o.find((m) => m.type === "control_cancel_request"));
    expect(cancel.request_id).toBe(req.request_id);
    expect((await stub.result()).subtype).toBe("error_during_execution");
    await stub.finish();
  });
});

describe("F31: the stub ends when its parent goes away", () => {
  t("stdin closing while idle ends it with exit code 0", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    stub.user("hi");
    await stub.result();
    expect(await stub.finish()).toBe(0);
    expect(stub.log().at(-1)).toMatchObject({ dir: "exit", code: 0, reason: "stdin-eof" });
  });

  t("stdin closing mid-turn ends the running command at once (inside 2 s), with exit code 0 and an aborted result", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    stub.user("work __stub_sleep_20000__");
    await stub.until((o) => o.find((m) => m.type === "assistant"));
    const closedAt = Date.now();
    stub.closeStdin();
    expect(await stub.exited).toBe(0);
    expect(Date.now() - closedAt).toBeLessThan(2000);
    expect(stub.results()).toHaveLength(1);
    expect(stub.results()[0]).toMatchObject({ subtype: "error_during_execution" });
  });

  t("F13: closing with no interrupt drops a message that is queued or still unread; neither ever runs", async () => {
    for (const readDelayMs of [0, 500]) {
      const d = dirs();
      const stub = new StubProc(d, { env: { readDelayMs } });
      stub.user("running __stub_sleep_20000__");
      await stub.until((o) => o.find((m) => m.type === "assistant"));
      stub.user("never runs", { priority: "later" });
      stub.closeStdin();
      expect(await stub.exited).toBe(0);
      expect(stub.results()).toHaveLength(1);
      const sid = String(stub.results()[0]!.session_id);
      expect(JSON.stringify(transcriptOf(d, sid))).not.toContain("never runs");
      expect(await quiet(stub, 700)).toBe(true);
    }
  });

  t("stdin closing while a question is open ends the turn (nobody can answer) and exits 0", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    stub.user(STUB_MARKERS.ask);
    const req = await stub.permissionRequest("AskUserQuestion");
    expect(await stub.finish()).toBe(0);
    expect(stub.of("control_cancel_request")[0]?.request_id).toBe(req.request_id);
    expect(stub.results()[0]).toMatchObject({ subtype: "error_during_execution" });
    expect(stub.log().at(-1)).toMatchObject({ dir: "exit", code: 0, reason: "stdin-eof" });
  });

  t("F10: after its stdin closes the stub lives CLAUDE_STUB_EOF_LINGER_MS before it exits 0 (a real claude: 20 to 60 s); SIGTERM still ends it at once", async () => {
    const d = dirs();
    const stub = new StubProc(d, { extraEnv: { CLAUDE_STUB_EOF_LINGER_MS: "1500" } });
    stub.user("hi");
    await stub.result();
    const closedAt = Date.now();
    stub.closeStdin();
    expect(await quiet(stub, 700)).toBe(true);
    expect(Bun.spawnSync(["/bin/kill", "-0", String(stub.pid)]).exitCode, "still alive 700 ms after EOF").toBe(0);
    expect(await stub.exited).toBe(0);
    expect(Date.now() - closedAt).toBeGreaterThanOrEqual(1400);
    expect(stub.log().at(-1)).toMatchObject({ dir: "exit", code: 0, reason: "stdin-eof", pid: stub.pid });

    const other = new StubProc(dirs(), { extraEnv: { CLAUDE_STUB_EOF_LINGER_MS: "60000" } });
    other.user("hi");
    await other.result();
    other.closeStdin();
    await Bun.sleep(200);
    process.kill(other.pid, "SIGTERM");
    expect(await other.exited).toBe(143);
    expect(other.log().at(-1)).toMatchObject({ dir: "exit", code: 143, reason: "SIGTERM" });
  });

  t("CLAUDE_STUB_TERM_DELAY_MS: SIGTERM takes that long to end it (a leftover that is still winding down)", async () => {
    const stub = new StubProc(dirs(), { extraEnv: { CLAUDE_STUB_TERM_DELAY_MS: "900" } });
    stub.user("hi");
    await stub.result();
    const sentAt = Date.now();
    process.kill(stub.pid, "SIGTERM");
    await Bun.sleep(300);
    expect(Bun.spawnSync(["/bin/kill", "-0", String(stub.pid)]).exitCode, "alive 300 ms after SIGTERM").toBe(0);
    expect(await stub.exited).toBe(143);
    expect(Date.now() - sentAt).toBeGreaterThanOrEqual(800);
  });

  t("CLAUDE_STUB_READ_HOLD_FILE: a message stays read-but-not-queued for as long as the file exists, with no timer", async () => {
    const d = dirs();
    const hold = path.join(d.cwd, "..", `read-hold-${counter}`);
    writeFileSync(hold, "held\n");
    const stub = new StubProc(d, { extraEnv: { CLAUDE_STUB_READ_HOLD_FILE: hold } });
    stub.user("held words");
    expect(await quiet(stub, 800), "nothing runs while the hold file exists").toBe(true);
    expect(stub.results()).toHaveLength(0);
    rmSync(hold);
    await stub.result();
    expect(stub.results()).toHaveLength(1);
    expect(await stub.finish()).toBe(0);
  });

  t("CLAUDE_STUB_START_GATE_FILE: the stub answers nothing it reads (no init, so no session id) until the file exists", async () => {
    const d = dirs();
    const gate = path.join(d.cwd, "..", `start-gate-${counter}`);
    const stub = new StubProc(d, { extraEnv: { CLAUDE_STUB_START_GATE_FILE: gate } });
    stub.user("held at the start");
    expect(await quiet(stub, 800), "no output, no session id").toBe(true);
    expect(stub.out.some((m) => m.type === "system" && m.subtype === "init")).toBe(false);
    writeFileSync(gate, "open\n");
    await stub.result();
    expect(stub.out.some((m) => m.type === "system" && m.subtype === "init")).toBe(true);
    expect(await stub.finish()).toBe(0);
  });

  t("an exit code 0 in the middle of a turn ends the stream with no result and no error", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    stub.user(STUB_MARKERS.exit0);
    expect(await stub.exited).toBe(0);
    expect(stub.results()).toEqual([]);
    expect(stub.stderr).toBe("");
    expect(stub.log().at(-1)).toMatchObject({ dir: "exit", code: 0, reason: "marker-exit0" });
  });

  t("a crash marker exits with its code and an error on stderr", async () => {
    const d = dirs();
    const a = new StubProc(d);
    a.user(STUB_MARKERS.crash);
    expect(await a.exited).toBe(1);
    expect(a.stderr).toContain("crashed on purpose");
    const b = new StubProc(dirs());
    b.user(STUB_MARKERS.crashWith(7));
    expect(await b.exited).toBe(7);
    expect(b.results()).toEqual([]);
  });

  t("SIGTERM ends it at once, even in a hung turn", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    stub.user(STUB_MARKERS.hang);
    await stub.until((o) => o.find((m) => m.type === "assistant"));
    stub.kill("SIGTERM");
    expect(await stub.exited).toBe(143);
    expect(stub.log().at(-1)).toMatchObject({ dir: "exit", reason: "SIGTERM" });
  });
});

describe("F32: result success with is_error, and background follow-up turns", () => {
  t("an API error is a result with subtype success and is_error true; the transcript line is an api-error assistant", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    stub.user(STUB_MARKERS.error);
    const result = await stub.result();
    expect(result).toMatchObject({ type: "result", subtype: "success", is_error: true, api_error_status: 500 });
    const line = transcriptOf(d, String(result.session_id)).find((l) => l.type === "assistant")!;
    expect(line.isApiErrorMessage).toBe(true);
    expect(isEndOfTurnEvent(line as ParsedJsonlEvent)).toBe(true);
    await stub.finish();
  });

  t("a usage limit: rate_limit_event rejected, an is_error result with the limit text", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    stub.user(STUB_MARKERS.limit);
    const result = await stub.result();
    expect((stub.of("rate_limit_event")[0]!.rate_limit_info as Msg).status).toBe("rejected");
    expect(result).toMatchObject({ subtype: "success", is_error: true });
    expect(String(result.result)).toMatch(/hit your limit/);
    await stub.finish();
  });

  t("rate_limit_event allowed_warning comes before the turn's messages", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    stub.user(`${STUB_MARKERS.rateWarn} hi`);
    await stub.result();
    const kinds = stub.out.map((m) => m.type);
    expect(kinds.indexOf("rate_limit_event")).toBeLessThan(kinds.indexOf("assistant"));
    expect((stub.of("rate_limit_event")[0]!.rate_limit_info as Msg).status).toBe("allowed_warning");
    await stub.finish();
  });

  t("a background command: task_started, a level signal, an idle session, then a follow-up turn with origin task-notification", async () => {
    const d = dirs();
    const stub = new StubProc(d, { env: { sessionStateEvents: true } });
    const uuid = stub.user(STUB_MARKERS.bg(1200));
    const first = await stub.result();
    expect(first.user_message_uuids).toEqual([uuid]);
    expect(first.origin).toBeUndefined();

    const started = stub.of("system", "task_started")[0]!;
    expect(started).toMatchObject({ task_type: "local_bash", is_backgrounded: true });
    const changed = stub.of("system", "background_tasks_changed");
    expect((changed[0]!.tasks as Msg[]).map((x) => x.task_id)).toEqual([started.task_id]);
    // F33: the live task does not hold `running`. The idle event is written
    // right after the result line, so wait for it to be read before asserting.
    await stub.until((o) =>
      o.find((m) => m.type === "system" && m.subtype === "session_state_changed" && m.state === "idle"),
    );
    const states = stub.of("system", "session_state_changed").map((m) => m.state);
    expect(states.at(-1)).toBe("idle");
    expect(stub.of("system", "task_notification")).toEqual([]);

    const followUp = await stub.result(2);
    expect(stub.of("system", "task_notification")[0]).toMatchObject({ task_id: started.task_id, status: "completed" });
    expect((stub.of("system", "background_tasks_changed")[1]!.tasks as Msg[])).toEqual([]);
    expect(followUp.origin).toEqual({ kind: "task-notification" });
    expect(followUp.user_message_uuids).toBeUndefined();
    expect(followUp.subtype).toBe("success");

    // The transcript carries the notification in the shapes claude-transcript reads.
    const lines = transcriptOf(d, String(followUp.session_id));
    const enqueue = lines.find((l) => l.type === "queue-operation" && l.operation === "enqueue")!;
    expect(taskNotificationContent(enqueue as ParsedJsonlEvent)).toContain(`<task-id>${String(started.task_id)}</task-id>`);
    const user = lines.find((l) => l.type === "user" && (l.origin as Msg | undefined)?.kind === "task-notification")!;
    expect(user).toBeTruthy();
    const chunks: string[] = [];
    mapJsonlEventToChunks(JSON.stringify(user), (_s, data) => chunks.push(data));
    expect(chunks).toContain('background task: Background command "stub background command" completed (exit code 0)');
    await stub.finish();
  });
});

describe("F15: a scheduled wake-up starts a turn with no origin and none of our ids", () => {
  t("the wake-up turn has no origin, no user_message_uuids, and a user line with no origin", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    const uuid = stub.user(`${STUB_MARKERS.wakeup(300)} schedule it`);
    const first = await stub.result();
    expect(first.user_message_uuids).toEqual([uuid]);
    const wake = await stub.result(2);
    expect(wake.origin).toBeUndefined();
    expect(wake.user_message_uuids).toBeUndefined();
    expect(wake.result).toBe("stub reply: Scheduled wake-up fired");
    const users = transcriptOf(d, String(wake.session_id)).filter((l) => l.type === "user" && typeof (l.message as Msg).content === "string");
    expect(users).toHaveLength(2);
    expect(users[1]!.origin).toBeUndefined();
    expect(users[1]!.uuid).not.toBe(uuid);
    await stub.finish();
  });
});

describe("F33: session_state_changed", () => {
  t("is not sent unless CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1", async () => {
    const stub = new StubProc(dirs());
    stub.user("hi");
    await stub.result();
    expect(stub.of("system", "session_state_changed")).toEqual([]);
    await stub.finish();
  });

  t("running, requires_action while a question is open, running, idle", async () => {
    const stub = new StubProc(dirs(), { env: { sessionStateEvents: true } });
    stub.user(STUB_MARKERS.ask);
    const req = await stub.permissionRequest("AskUserQuestion");
    stub.answer(req, { behavior: "allow", updatedInput: { ...((req.request as Msg).input as Msg), answers: { [STUB_QUESTION]: "Red" } } });
    await stub.result();
    await stub.until((o) => o.filter((m) => m.subtype === "session_state_changed").length >= 4);
    expect(stub.of("system", "session_state_changed").map((m) => m.state)).toEqual(["running", "requires_action", "running", "idle"]);
    await stub.finish();
  });
});

describe("P19: the CLI's version and capabilities", () => {
  t("by default init and initialize report 2.1.350 with interrupt_receipt_v1, and --version agrees", async () => {
    const v = coreSpawnSync(process.execPath, [claudeStubPath(), "--version"], { encoding: "utf8" });
    expect(String(v.stdout)).toBe("2.1.350 (Claude Code)\n");
    const stub = new StubProc(dirs());
    expect((await stub.request("initialize")).response?.claude_code_version).toBe("2.1.350");
    stub.user("hi");
    await stub.result();
    expect(stub.of("system", "init")[0]).toMatchObject({ claude_code_version: "2.1.350", capabilities: ["interrupt_receipt_v1"] });
    await stub.finish();
  });

  t("without interrupt_receipt_v1 the version is the old one, interrupt answers empty and cancel_queued is IGNORED", async () => {
    const env = { CLAUDE_STUB_CAPS: "" };
    const v = coreSpawnSync(process.execPath, [claudeStubPath(), "--version"], { encoding: "utf8", env: { ...process.env, ...env } });
    expect(String(v.stdout)).toBe("2.1.300 (Claude Code)\n");
    const stub = new StubProc(dirs(), { env: { readDelayMs: 300 }, extraEnv: env });
    expect((await stub.request("initialize")).response?.claude_code_version).toBe("2.1.300");
    stub.user("slow __stub_hang__");
    await stub.until((o) => o.find((m) => m.type === "assistant"));
    expect(stub.of("system", "init")[0]!.capabilities).toBeUndefined();
    const b = stub.user("survivor");
    const reply = await stub.request("interrupt", { cancel_queued: true });
    expect(reply.subtype).toBe("success");
    expect(reply.response).toEqual({});
    // The field was ignored: nothing was cancelled, so the message still runs.
    await stub.result(2);
    expect(stub.results()[1]).toMatchObject({ subtype: "success", user_message_uuids: [b] });
    await stub.finish();
  });

  t("CLAUDE_STUB_VERSION overrides the version, and `unknown` leaves it out of init and initialize and fails --version", async () => {
    const stub = new StubProc(dirs(), { extraEnv: { CLAUDE_STUB_VERSION: "2.1.400" } });
    expect((await stub.request("initialize")).response?.claude_code_version).toBe("2.1.400");
    stub.user("hi");
    await stub.result();
    expect(stub.of("system", "init")[0]!.claude_code_version).toBe("2.1.400");
    await stub.finish();

    const unknown = new StubProc(dirs(), { extraEnv: { CLAUDE_STUB_VERSION: "unknown" } });
    const init = await unknown.request("initialize");
    expect(init.response && "claude_code_version" in init.response).toBe(false);
    unknown.user("hi");
    await unknown.result();
    expect(unknown.of("system", "init")[0] && "claude_code_version" in unknown.of("system", "init")[0]!).toBe(false);
    expect(unknown.of("system", "init")[0]!.capabilities).toBeUndefined();
    await unknown.finish();
    const v = coreSpawnSync(process.execPath, [claudeStubPath(), "--version"], { encoding: "utf8", env: { ...process.env, CLAUDE_STUB_VERSION: "unknown" } });
    expect(v.status).toBe(1);
  });
});

describe("F14: foreground commands, background_tasks and stop_task", () => {
  t("a foreground Bash command starts a local_bash task that is not backgrounded, with the real tool_use_id; tool_progress names another", async () => {
    const stub = new StubProc(dirs());
    stub.user(STUB_MARKERS.fg(300));
    const started = await stub.until((o) => o.find((m) => m.subtype === "task_started"));
    expect(started).toMatchObject({ task_type: "local_bash", is_backgrounded: false });
    const toolUse = stub.of("assistant")[0]!;
    const block = ((toolUse.message as Msg).content as Msg[])[0]!;
    expect(started.tool_use_id).toBe(block.id);
    const progress = await stub.until((o) => o.find((m) => m.type === "tool_progress"));
    expect(progress.tool_use_id).not.toBe(started.tool_use_id);
    expect(progress.task_id).toBe(started.task_id);
    const result = await stub.result();
    expect(result.result).toBe("stub reply: " + STUB_MARKERS.fg(300));
    expect(stub.of("system", "background_tasks_changed")).toEqual([]);
    await stub.finish();
  });

  t("background_tasks with the real tool_use_id moves it to the background: the turn finishes while the command runs, then a notification and a follow-up turn", async () => {
    const stub = new StubProc(dirs());
    stub.user(STUB_MARKERS.fg(1500));
    const started = await stub.until((o) => o.find((m) => m.subtype === "task_started"));
    const t0 = Date.now();
    const reply = await stub.request("background_tasks", { tool_use_id: started.tool_use_id });
    expect(reply.response).toEqual({ backgrounded: true });
    const first = await stub.result();
    expect(Date.now() - t0).toBeLessThan(1000); // far less than the command's 1500 ms
    expect(first.is_error).toBe(false);
    const changed = stub.of("system", "background_tasks_changed")[0]!;
    expect((changed.tasks as Msg[]).map((x) => x.task_id)).toEqual([started.task_id]);
    const toolResult = stub.of("user")[0]!;
    expect(msgText(toolResult)).toContain(`running in background with ID: ${String(started.task_id)}`);
    expect(stub.of("system", "task_notification")).toEqual([]);
    const followUp = await stub.result(2);
    expect(followUp.origin).toEqual({ kind: "task-notification" });
    expect(stub.of("system", "task_notification")[0]).toMatchObject({ task_id: started.task_id, status: "completed" });
    await stub.finish();
  });

  t("the id in tool_progress finds nothing: backgrounded false, the command stays in the foreground", async () => {
    const stub = new StubProc(dirs());
    stub.user(STUB_MARKERS.fg(700));
    await stub.until((o) => o.find((m) => m.subtype === "task_started"));
    const progress = await stub.until((o) => o.find((m) => m.type === "tool_progress"));
    const reply = await stub.request("background_tasks", { tool_use_id: progress.tool_use_id });
    expect(reply.response).toEqual({ backgrounded: false });
    expect(stub.results()).toEqual([]);
    await stub.result();
    expect(stub.of("system", "background_tasks_changed")).toEqual([]);
    expect(stub.of("system", "task_notification")).toEqual([]);
    await stub.finish();
  });

  t("stop_task ends a background task: a stopped notification, an empty level signal, and no completion afterwards", async () => {
    const stub = new StubProc(dirs(), { env: { sessionStateEvents: true } });
    stub.user(STUB_MARKERS.bg(600));
    const started = await stub.until((o) => o.find((m) => m.subtype === "task_started"));
    await stub.result();
    const reply = await stub.request("stop_task", { task_id: started.task_id });
    expect(reply.subtype).toBe("success");
    const stopped = await stub.until((o) => o.find((m) => m.subtype === "task_notification"));
    expect(stopped).toMatchObject({ task_id: started.task_id, status: "stopped" });
    // The empty level signal is its own line after the notification: wait for it, a loaded runner may not have read it yet.
    const emptied = await stub.until((o) => o.find((m) => m.subtype === "background_tasks_changed" && (m.tasks as Msg[]).length === 0));
    expect(emptied.tasks).toEqual([]);
    await new Promise((r) => setTimeout(r, 900)); // well past the original end time
    expect(stub.of("system", "background_tasks_changed").at(-1)).toBe(emptied); // nothing listed the task again
    expect(stub.of("system", "task_notification").map((m) => m.status)).toEqual(["stopped"]);
    expect(stub.results()).toHaveLength(1); // no follow-up turn
    const unknown = await stub.request("stop_task", { task_id: "nope" });
    expect(unknown.subtype).toBe("error");
    await stub.finish();
  });

  t("stop_task on a foreground command ends it at once with a stopped notification", async () => {
    const stub = new StubProc(dirs());
    stub.user(STUB_MARKERS.fg(20000));
    const started = await stub.until((o) => o.find((m) => m.subtype === "task_started"));
    expect((await stub.request("stop_task", { task_id: started.task_id })).subtype).toBe("success");
    const result = await stub.result();
    expect(result.is_error).toBe(false);
    expect(stub.of("system", "task_notification")[0]).toMatchObject({ task_id: started.task_id, status: "stopped" });
    await stub.finish();
  });
});

describe("/clear and the new session file", () => {
  t("CLAUDE_STUB_NEWFILE_DELAY_MS: the new file does not exist yet when the result arrives, and appears later; the command lines are in the old file", async () => {
    const d = dirs();
    const stub = new StubProc(d, { extraEnv: { CLAUDE_STUB_NEWFILE_DELAY_MS: "600" } });
    stub.user("before");
    const oldId = await sessionOf(stub);
    await stub.result();
    stub.user("/clear");
    const reset = await stub.until((o) => o.find((m) => m.type === "conversation_reset"));
    const newFile = jsonlPathFor(d.cwd, String(reset.new_conversation_id), d.configDir);
    await stub.result(2);
    expect(existsSync(newFile)).toBe(false);
    expect(JSON.stringify(transcriptOf(d, oldId).slice(-2))).toContain("<command-name>/clear</command-name>");
    for (let i = 0; i < 100 && !existsSync(newFile); i++) await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(newFile)).toBe(true);
    await stub.finish();
  });

  t("without the delay the new file exists when the result arrives", async () => {
    const d = dirs();
    const stub = new StubProc(d);
    stub.user("/clear");
    const reset = await stub.until((o) => o.find((m) => m.type === "conversation_reset"));
    await stub.result();
    expect(existsSync(jsonlPathFor(d.cwd, String(reset.new_conversation_id), d.configDir))).toBe(true);
    await stub.finish();
  });
});

describe("start-up guards", () => {
  t("exits 2 with a message when CLAUDE_CONFIG_DIR is unset, and writes nothing", () => {
    const d = dirs();
    const r = coreSpawnSync(process.execPath, [claudeStubPath(), ...STREAM_ARGS], { encoding: "utf8", cwd: d.cwd, env: { ...process.env, CLAUDE_CONFIG_DIR: "" } });
    expect(r.status).toBe(2);
    expect(String(r.stderr)).toContain("CLAUDE_CONFIG_DIR is not set");
    expect(String(r.stdout)).toBe("");
  });

  t("claudeStubEnv always sets CLAUDE_CONFIG_DIR", () => {
    for (const o of [{ configDir: "/c" }, { configDir: "/c", log: "/l", sessionStateEvents: true, readDelayMs: 1, stepMs: 2, model: "m" }]) {
      expect(claudeStubEnv(o).CLAUDE_CONFIG_DIR).toBe("/c");
    }
    expect(claudeStubEnv({ configDir: "/c", version: "2.1.1", caps: ["a", "b"], newFileDelayMs: 5, strictArgv: true })).toMatchObject({
      CLAUDE_STUB_VERSION: "2.1.1",
      CLAUDE_STUB_CAPS: "a,b",
      CLAUDE_STUB_NEWFILE_DELAY_MS: "5",
      CLAUDE_STUB_STRICT_ARGV: "1",
    });
  });

  t("CLAUDE_STUB_STRICT_ARGV=1 rejects an unknown flag and accepts what the SDK sends", async () => {
    const d = dirs();
    const bad = coreSpawnSync(process.execPath, [claudeStubPath(), ...STREAM_ARGS, "--frobnicate"], {
      encoding: "utf8",
      cwd: d.cwd,
      env: { ...process.env, CLAUDE_CONFIG_DIR: d.configDir, CLAUDE_STUB_STRICT_ARGV: "1" },
    });
    expect(bad.status).toBe(2);
    expect(String(bad.stderr)).toContain("unknown option '--frobnicate'");
    // Without the switch the same flag is ignored, like the stub always did.
    const lenient = new StubProc(d, { args: [...STREAM_ARGS, "--frobnicate"] });
    lenient.user("hi");
    await lenient.result();
    await lenient.finish();
    const strict = new StubProc(dirs(), { args: [...STREAM_ARGS, "--permission-mode=default", "--setting-sources", "user,project", "--model", "m"], extraEnv: { CLAUDE_STUB_STRICT_ARGV: "1" } });
    strict.user("hi");
    expect((await strict.result()).subtype).toBe("success");
    await strict.finish();
  });
});

describe("control requests", () => {
  t("set_permission_mode changes the mode of the next init; an unknown mode is an error", async () => {
    const stub = new StubProc(dirs());
    expect((await stub.request("set_permission_mode", { mode: "plan" })).subtype).toBe("success");
    const bad = await stub.request("set_permission_mode", { mode: "nonsense" });
    expect(bad.subtype).toBe("error");
    expect(bad.error).toContain("nonsense");
    stub.user("hi");
    await stub.result();
    expect(stub.of("system", "init")[0]!.permissionMode).toBe("plan");
    await stub.finish();
  });

  t("set_model is reported by the next init", async () => {
    const stub = new StubProc(dirs());
    await stub.request("set_model", { model: "claude-sonnet-x" });
    stub.user("hi");
    await stub.result();
    expect(stub.of("system", "init")[0]!.model).toBe("claude-sonnet-x");
    await stub.finish();
  });

  t("an unknown subtype is an error response, and a known side request is acknowledged", async () => {
    const stub = new StubProc(dirs());
    expect((await stub.request("get_settings")).subtype).toBe("success");
    const bad = await stub.request("frobnicate");
    expect(bad.subtype).toBe("error");
    expect(bad.error).toContain("frobnicate");
    await stub.finish();
  });

  t("cancel_async_message drops a queued message by uuid", async () => {
    const stub = new StubProc(dirs());
    stub.user("slow __stub_hang__");
    await stub.until((o) => o.find((m) => m.type === "assistant"));
    const b = stub.user("drop me", { priority: "later" });
    const r = await stub.request("cancel_async_message", { message_uuid: b });
    expect(r.response?.cancelled).toBe(true);
    await stub.request("interrupt");
    await stub.result();
    expect(await quiet(stub, 300)).toBe(true);
    expect(stub.results()).toHaveLength(1);
    await stub.finish();
  });
});

test("the stub's transcript path is the one claude-session-path.ts computes", () => {
  const cwd = "/some/Work dir/with.dots";
  expect(transcriptPath(cwd, "abc", { CLAUDE_CONFIG_DIR: "/cfg" })).toBe(jsonlPathFor(cwd, "abc", "/cfg"));
  expect(transcriptPath(cwd, "abc", { CLAUDE_CONFIG_DIR: "/cfg" })).toBe("/cfg/projects/-some-Work-dir-with-dots/abc.jsonl");
});

test("the stub file is executable with a bun shebang", () => {
  const file = claudeStubPath();
  expect(readFileSync(file, "utf8").startsWith("#!/usr/bin/env bun\n")).toBe(true);
  if (!AGETOR_WINDOWS_SKIP) expect((statSync(file).mode & 0o100) !== 0).toBe(true);
});
