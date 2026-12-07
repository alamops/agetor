// POST /ask-questions/:id/answer for a Claude (scraper) card, with the tmux driver stubbed:
// what the route does with each result of `driveAskAnswers`. A `"notes-abort"` sends nothing to
// Claude and saves the answer to the task's Messages tray; a `"typed-abort"` sends the answer as a
// message with the option and its note. The real driver is covered in claude-tmux-askdrive.test.ts.
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-server-claude-ask-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.AGETOR_API_PORT = "4499";

// Loaded in beforeAll, after AGETOR_DATA_DIR above: db.ts opens on first import.
let claudeTmux: typeof import("./claude-tmux.ts");
let orchestrator: typeof import("./orchestrator.ts");
let server: { stop: () => void } | null = null;
let token: string;
const url = (p: string) => `http://127.0.0.1:4499${p}`;

beforeAll(async () => {
  claudeTmux = await import("./claude-tmux.ts");
  orchestrator = await import("./orchestrator.ts");
  const { startApiServer, API_TOKEN } = await import("./server.ts");
  server = startApiServer() as unknown as { stop: () => void };
  token = API_TOKEN;
});

afterAll(() => {
  server?.stop?.();
});

afterEach(() => {
  spies.forEach((s) => s.mockRestore());
  spies = [];
});

let spies: Array<{ mockRestore: () => void }> = [];

const NOTE_REASON = "Claude's notes field couldn't be confirmed, so nothing was sent";

async function post(id: string, body: unknown): Promise<Response> {
  return fetch(url(`/ask-questions/${id}/answer`), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** A claude-code task with one single-choice card: the preview layout (no Type row) unless
 *  `typeRow` is set, which is the ordinary layout. */
async function seedCard(taskId: string, opts: { archived?: boolean; typeRow?: boolean } = {}) {
  const { tasks } = await import("./db.ts");
  const { registerScrapedAskQuestions } = await import("./interactions.ts");
  const cwd = mkdtempSync(path.join(tmpdir(), `agetor-claude-ask-${taskId}-`));
  tasks.insert({
    id: taskId, title: taskId, prompt: "", column: "running",
    agent: "claude-code", workdir: cwd, isolation: "none", taskType: "task",
    branch: null, branchSource: "created", worktreePath: null, baseRef: null, prUrl: null, mode: null,
    model: "opus-4.7", effort: null, speed: "off", maxMode: false, opencodeServer: "shared",
    references: [], backlog: [], plans: [], draft: null, runId: `run-${taskId}`,
    createdAt: Date.now(), updatedAt: Date.now(), hasOpenableRun: false,
    pendingInteractionCount: 0, openTerminalCount: 0, archivedAt: opts.archived ? Date.now() : null,
  });
  return registerScrapedAskQuestions({
    taskId,
    runId: `run-${taskId}`,
    fingerprint: `fp-${taskId}`,
    questions: [{
      question: "Which layout?",
      multiSelect: false,
      hasTypeRow: opts.typeRow === true,
      options: [{ label: "Red" }, { label: "Blue" }],
    }],
  });
}

function stubDrive(result: boolean | "typed-abort" | "notes-abort") {
  const drive = spyOn(claudeTmux, "driveAskAnswers").mockImplementation(
    (async () => result) as unknown as typeof claudeTmux.driveAskAnswers,
  );
  const dismiss = spyOn(claudeTmux, "dismissAskModalForMessage").mockImplementation(async () => true);
  const send = spyOn(orchestrator, "sendInput").mockImplementation(
    (async () => ({ delivered: true })) as unknown as typeof orchestrator.sendInput,
  );
  spies.push(drive, dismiss, send);
  return { drive, dismiss, send };
}

const BODY = { answers: [{ selected: ["Red"], custom: "use a darker shade" }] };

test("notes-abort: nothing is sent, the tray holds the option and note, the card is resolved", async () => {
  const { tasks } = await import("./db.ts");
  const { listPendingForTask } = await import("./interactions.ts");
  const card = await seedCard("t-na");
  const { drive, dismiss, send } = stubDrive("notes-abort");

  const res = await post(card.id, BODY);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    ok: false,
    delivery: "drive",
    withheld: true,
    savedToBacklog: true,
    reason: `${NOTE_REASON} — your answer is saved in the Messages tray`,
  });
  expect(drive).toHaveBeenCalledTimes(1);
  // Nothing reaches Claude: no Escape, no message.
  expect(dismiss).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  // One tray item with the option and the note together.
  const backlog = tasks.get("t-na")!.backlog;
  expect(backlog).toHaveLength(1);
  expect(backlog[0]!.text).toContain("Red. Notes: use a darker shade");
  expect(backlog[0]!.text).toContain("Which layout?");
  // The card is resolved, so the scraper can collect a fresh one.
  expect(listPendingForTask("t-na")).toHaveLength(0);
});

test("notes-abort on an archived task makes no claim of a save", async () => {
  const { tasks } = await import("./db.ts");
  const { listPendingForTask } = await import("./interactions.ts");
  const card = await seedCard("t-na-arch", { archived: true });
  const { dismiss, send } = stubDrive("notes-abort");

  const res = await post(card.id, BODY);
  expect(res.status).toBe(200);
  const body = await res.json() as Record<string, unknown>;
  expect(body).toEqual({ ok: false, delivery: "drive", savedToBacklog: false, reason: NOTE_REASON });
  expect("withheld" in body).toBe(false);
  expect(dismiss).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(tasks.get("t-na-arch")!.backlog).toHaveLength(0);
  expect(listPendingForTask("t-na-arch")).toHaveLength(0);
});

test("notes-abort twice with the same answer leaves one tray item", async () => {
  const { tasks } = await import("./db.ts");
  const first = await seedCard("t-na-twice");
  stubDrive("notes-abort");
  expect((await post(first.id, BODY)).status).toBe(200);
  const { registerScrapedAskQuestions } = await import("./interactions.ts");
  const second = registerScrapedAskQuestions({
    taskId: "t-na-twice", runId: "run-t-na-twice", fingerprint: "fp-again",
    questions: [{ question: "Which layout?", multiSelect: false, hasTypeRow: false, options: [{ label: "Red" }, { label: "Blue" }] }],
  });
  const res = await post(second.id, BODY);
  expect(((await res.json()) as { savedToBacklog?: boolean }).savedToBacklog).toBe(true);
  expect(tasks.get("t-na-twice")!.backlog).toHaveLength(1);
});

test("typed-abort: the modal is dismissed and one message carries the option and the note", async () => {
  const { tasks } = await import("./db.ts");
  const { listPendingForTask } = await import("./interactions.ts");
  const card = await seedCard("t-ta", { typeRow: true });
  const { dismiss, send } = stubDrive("typed-abort");

  const res = await post(card.id, BODY);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, delivery: "message" });
  expect(dismiss).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
  const [runId, text] = send.mock.calls[0]!;
  expect(runId).toBe("run-t-ta");
  expect(text).toContain("Red. Notes: use a darker shade");
  // A typed-abort never touches the tray.
  expect(tasks.get("t-ta")!.backlog).toHaveLength(0);
  expect(listPendingForTask("t-ta")).toHaveLength(0);
});

test("a successful drive reports ok with no withheld fields and sends nothing else", async () => {
  const card = await seedCard("t-ok", { typeRow: true });
  const { dismiss, send } = stubDrive(true);
  const res = await post(card.id, BODY);
  expect(await res.json()).toEqual({ ok: true, delivery: "drive" });
  expect(dismiss).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

test("a failed drive (false) is not a notes-abort: no tray item, no claim", async () => {
  const { tasks } = await import("./db.ts");
  const card = await seedCard("t-fail", { typeRow: true });
  stubDrive(false);
  const res = await post(card.id, BODY);
  const body = await res.json() as Record<string, unknown>;
  expect(body).toEqual({ ok: false, delivery: "drive" });
  expect(tasks.get("t-fail")!.backlog).toHaveLength(0);
});
