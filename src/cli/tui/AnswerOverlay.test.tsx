import { test, expect } from "bun:test";
import { render } from "ink-testing-library";
import { AnswerOverlay } from "./AnswerOverlay.tsx";
import { ApiError, type AgetorClient } from "../api-client.ts";
import type { AnyRequest } from "../../bun/interactions.ts";

const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const ENTER = "\r";
const SPACE = " ";
const ESC = String.fromCharCode(27);
const DOWN = String.fromCharCode(27) + "[B"; // ESC [ B
const UP = String.fromCharCode(27) + "[A"; // ESC [ A

function fakeClient(
  req: AnyRequest,
  capture: (a: unknown) => void,
  opts: { fxOk?: boolean } = {},
): AgetorClient {
  return {
    pendingInteractions: async () => [req],
    answerAskQuestions: async (id: string, answers: unknown) => {
      capture({ id, answers });
      return { ok: true };
    },
    answerTmuxPrompt: async (id: string, body: unknown) => {
      capture({ id, body });
      return { ok: true };
    },
    answerFxPermission: async (id: string, body: unknown) => {
      capture({ id, body });
      return { ok: opts.fxOk ?? true };
    },
  } as unknown as AgetorClient;
}

test("single-select: down then Enter submits the highlighted option", async () => {
  let captured: unknown = null;
  let done = "";
  const req = {
    kind: "ask_questions", id: "q1", taskId: "t1", runId: "r1", createdAt: 0,
    questions: [{ question: "Pick", options: [{ label: "A" }, { label: "B" }] }],
  } as unknown as AnyRequest;
  const { stdin } = render(
    <AnswerOverlay client={fakeClient(req, (a) => { captured = a; })} taskId="t1" onDone={(m) => { done = m; }} onCancel={() => {}} />,
  );
  await wait();
  stdin.write(DOWN);
  await wait();
  stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({ id: "q1", answers: [{ selected: ["B"] }] });
  expect(done).toBe("✓ answered");
});

test("cursor duplicate labels submit the second option's id", async () => {
  let captured: unknown = null;
  const req = {
    kind: "ask_questions", id: "q-dup", taskId: "t1", runId: "r1", createdAt: 0,
    source: "cursor",
    questions: [{
      question: "Which Alpha?",
      options: [{ id: "a", label: "Alpha" }, { id: "a2", label: "Alpha" }],
    }],
  } as unknown as AnyRequest;
  const ui = render(
    <AnswerOverlay client={fakeClient(req, (a) => { captured = a; })} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  expect(ui.lastFrame() ?? "").toContain("Alpha (a2)");
  ui.stdin.write(DOWN);
  await wait();
  ui.stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({
    id: "q-dup",
    answers: [{ selected: ["Alpha"], selectedOptionIds: ["a2"] }],
  });
  ui.unmount();
});

// Cross-agent contract (b): a pipeline parent's pending list aggregates its
// hidden step tasks' cards — the overlay names the step task the card
// belongs to when it isn't the task `g` was pressed on.
test("a card whose taskId differs from the overlay's taskId (a pipeline step's card) names that step task", async () => {
  const req = {
    kind: "ask_questions", id: "q1", taskId: "step-task-1abcdef", runId: "r1", createdAt: 0,
    questions: [{ question: "Pick", options: [{ label: "A" }] }],
  } as unknown as AnyRequest;
  const client = {
    ...fakeClient(req, () => {}),
    getPipelineRun: async () => ({ steps: [{ id: "step-task-1abcdef", helperOfTaskId: null }] }),
  } as unknown as AgetorClient;
  const { lastFrame } = render(
    <AnswerOverlay client={client} taskId="parent-1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  expect(lastFrame()).toContain("↳ on step task step-tas");
});

test("a helper's card names the helper task, and an unreadable owner is just a task", async () => {
  const req = {
    kind: "ask_questions", id: "q1", taskId: "help-task-1abcdef", runId: "r1", createdAt: 0,
    questions: [{ question: "Pick", options: [{ label: "A" }] }],
  } as unknown as AnyRequest;
  const helper = {
    ...fakeClient(req, () => {}),
    getPipelineRun: async () => ({ steps: [{ id: "help-task-1abcdef", helperOfTaskId: "step-1" }] }),
  } as unknown as AgetorClient;
  const known = render(<AnswerOverlay client={helper} taskId="parent-1" onDone={() => {}} onCancel={() => {}} />);
  await wait();
  expect(known.lastFrame()).toContain("↳ on helper task help-tas");
  known.unmount();
  const broken = {
    ...fakeClient(req, () => {}),
    getPipelineRun: async () => { throw new Error("nope"); },
  } as unknown as AgetorClient;
  const unknown = render(<AnswerOverlay client={broken} taskId="parent-1" onDone={() => {}} onCancel={() => {}} />);
  await wait();
  expect(unknown.lastFrame()).toContain("↳ on task help-tas");
  unknown.unmount();
});

test("a cursor card shows args.title above the question", async () => {
  const req = {
    kind: "ask_questions", id: "q1", taskId: "t1", runId: "r1", createdAt: 0,
    source: "cursor", title: "Pick one",
    questions: [{ question: "Which option?", options: [{ label: "Alpha" }] }],
  } as unknown as AnyRequest;
  const { lastFrame } = render(
    <AnswerOverlay client={fakeClient(req, () => {})} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  const frame = lastFrame() ?? "";
  expect(frame).toContain("Pick one");
  expect(frame.indexOf("Pick one")).toBeLessThan(frame.indexOf("Which option?"));
});

test("a card on the overlay's own task carries no step-task note", async () => {
  const req = {
    kind: "ask_questions", id: "q1", taskId: "t1", runId: "r1", createdAt: 0,
    questions: [{ question: "Pick", options: [{ label: "A" }] }],
  } as unknown as AnyRequest;
  const { lastFrame } = render(
    <AnswerOverlay client={fakeClient(req, () => {})} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  expect(lastFrame()).not.toContain("on step task");
});

test("multi-select: space toggles, Enter submits the set in pick order", async () => {
  let captured: unknown = null;
  const req = {
    kind: "ask_questions", id: "q2", taskId: "t1", runId: "r1", createdAt: 0,
    questions: [{ question: "Pick many", multiSelect: true, options: [{ label: "X" }, { label: "Y" }, { label: "Z" }] }],
  } as unknown as AnyRequest;
  const { stdin } = render(
    <AnswerOverlay client={fakeClient(req, (a) => { captured = a; })} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  stdin.write(SPACE); // toggle X (index 0)
  await wait();
  stdin.write(DOWN);
  await wait();
  stdin.write(DOWN); // cursor at Z (index 2)
  await wait();
  stdin.write(SPACE); // toggle Z
  await wait();
  stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({ id: "q2", answers: [{ selected: ["X", "Z"] }] });
});

test("claude host card: choosing a key sends { key }", async () => {
  let captured: unknown = null;
  const req = {
    kind: "tmux_prompt", id: "p1", taskId: "t1", runId: "r1", paneText: "Proceed?",
    choices: [{ key: "1", label: "Yes" }, { key: "2", label: "No" }],
  } as unknown as AnyRequest;
  const { stdin } = render(
    <AnswerOverlay client={fakeClient(req, (a) => { captured = a; })} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  stdin.write(ENTER); // cursor at 0 → "Yes"
  await wait();
  expect(captured).toEqual({ id: "p1", body: { key: "1" } });
});

test("claude host card: the trailing Reject entry sends { reject:true }", async () => {
  let captured: unknown = null;
  const req = {
    kind: "tmux_prompt", id: "p2", taskId: "t1", runId: "r1", paneText: "Proceed?",
    choices: [{ key: "1", label: "Yes" }, { key: "2", label: "No" }],
  } as unknown as AnyRequest;
  const { stdin } = render(
    <AnswerOverlay client={fakeClient(req, (a) => { captured = a; })} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  stdin.write(DOWN);
  await wait();
  stdin.write(DOWN); // choices = [Yes, No, Reject] → index 2
  await wait();
  stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({ id: "p2", body: { reject: true } });
});

test("single-select Other → captures a free-text custom answer", async () => {
  let captured: unknown = null;
  const req = {
    kind: "ask_questions", id: "q3", taskId: "t1", runId: "r1", createdAt: 0,
    questions: [{ question: "Pick", options: [{ label: "A" }, { label: "B" }] }],
  } as unknown as AnyRequest;
  const { stdin } = render(
    <AnswerOverlay client={fakeClient(req, (a) => { captured = a; })} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  stdin.write(DOWN); // B
  await wait();
  stdin.write(DOWN); // ✎ Other (index 2)
  await wait();
  stdin.write(ENTER); // drop into the text field
  await wait();
  stdin.write("my own answer");
  await wait();
  stdin.write(ENTER); // submit
  await wait();
  expect(captured).toEqual({ id: "q3", answers: [{ selected: [], custom: "my own answer" }] });
});

test("multi-select Other + an option → submits both", async () => {
  let captured: unknown = null;
  const req = {
    kind: "ask_questions", id: "q4", taskId: "t1", runId: "r1", createdAt: 0,
    questions: [{ question: "Pick many", multiSelect: true, options: [{ label: "X" }, { label: "Y" }, { label: "Z" }] }],
  } as unknown as AnyRequest;
  // labels = [X, Y, Z, ✎ Other] → Other is index 3
  const { stdin } = render(
    <AnswerOverlay client={fakeClient(req, (a) => { captured = a; })} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  stdin.write(SPACE); // toggle X (index 0)
  await wait();
  stdin.write(DOWN);
  await wait();
  stdin.write(DOWN);
  await wait();
  stdin.write(DOWN); // cursor at Other (index 3)
  await wait();
  stdin.write(SPACE); // toggle Other
  await wait();
  stdin.write(ENTER); // drop into the text field
  await wait();
  stdin.write("extra");
  await wait();
  stdin.write(ENTER); // submit
  await wait();
  expect(captured).toEqual({ id: "q4", answers: [{ selected: ["X"], custom: "extra" }] });
});

test("multi-select: Enter with nothing picked shows a hint and submits nothing", async () => {
  let captured: unknown = null;
  const req = {
    kind: "ask_questions", id: "q5", taskId: "t1", runId: "r1", createdAt: 0,
    questions: [{ question: "Pick", multiSelect: true, options: [{ label: "A" }, { label: "B" }] }],
  } as unknown as AnyRequest;
  const { stdin, lastFrame } = render(
    <AnswerOverlay client={fakeClient(req, (a) => { captured = a; })} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  stdin.write(ENTER); // nothing toggled → no submit
  await wait();
  expect(captured).toBeNull();
  expect(lastFrame() ?? "").toContain("pick an option");
});

test("single-select Other: a dragged path is sanitized into the custom answer", async () => {
  let captured: unknown = null;
  const req = {
    kind: "ask_questions", id: "qd", taskId: "t1", runId: "r1", createdAt: 0,
    questions: [{ question: "Pick", options: [{ label: "A" }] }],
  } as unknown as AnyRequest;
  const { stdin } = render(
    <AnswerOverlay client={fakeClient(req, (a) => { captured = a; })} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  stdin.write(DOWN); // A → ✎ Other (index 1)
  await wait();
  stdin.write(ENTER); // into the text field
  await wait();
  stdin.write("/Users/me/My\\ Shot.png"); // dropped path
  await wait();
  stdin.write(ENTER); // submit
  await wait();
  expect(captured).toEqual({ id: "qd", answers: [{ selected: [], custom: "/Users/me/My Shot.png" }] });
});

/* ── fx_permission ────────────────────────────────────────────────────── */

test("fx_permission: renders the tool call title, kind, mode, option names, and the Dismiss row", async () => {
  const req = {
    kind: "fx_permission", id: "fx1", taskId: "t1", runId: "r1", createdAt: 0,
    toolCall: { toolCallId: "tc1", title: "Write file", kind: "edit" },
    options: [{ optionId: "allow", name: "Allow once" }, { optionId: "always", name: "Allow always" }],
    mode: "ask",
  } as unknown as AnyRequest;
  const { lastFrame, unmount } = render(
    <AnswerOverlay client={fakeClient(req, () => {})} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  const frame = lastFrame() ?? "";
  expect(frame).toContain("Write file");
  expect(frame).toContain("[edit]");
  expect(frame).toContain("(ask)");
  expect(frame).toContain("Allow once");
  expect(frame).toContain("Allow always");
  expect(frame).toContain("Dismiss (reject)");
  unmount();
});

test("fx_permission: DOWN then Enter on an option answers with { optionId }", async () => {
  let captured: unknown = null;
  let done = "";
  const req = {
    kind: "fx_permission", id: "fx2", taskId: "t1", runId: "r1", createdAt: 0,
    toolCall: { toolCallId: "tc2", title: "Run command", kind: "execute" },
    options: [{ optionId: "allow", name: "Allow once" }, { optionId: "always", name: "Allow always" }],
    mode: "ask",
  } as unknown as AnyRequest;
  const { stdin, unmount } = render(
    <AnswerOverlay client={fakeClient(req, (a) => { captured = a; })} taskId="t1" onDone={(m) => { done = m; }} onCancel={() => {}} />,
  );
  await wait();
  stdin.write(DOWN); // cursor -> "Allow always" (index 1)
  await wait();
  stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({ id: "fx2", body: { optionId: "always" } });
  expect(done).toContain("answered");
  unmount();
});

test("fx_permission: navigating to the Dismiss row + Enter sends { cancel: true }", async () => {
  let captured: unknown = null;
  let done = "";
  const req = {
    kind: "fx_permission", id: "fx3", taskId: "t1", runId: "r1", createdAt: 0,
    toolCall: { toolCallId: "tc3", title: "Delete file", kind: "delete" },
    options: [{ optionId: "allow", name: "Allow once" }],
    mode: "auto",
  } as unknown as AnyRequest;
  const { stdin, unmount } = render(
    <AnswerOverlay client={fakeClient(req, (a) => { captured = a; })} taskId="t1" onDone={(m) => { done = m; }} onCancel={() => {}} />,
  );
  await wait();
  // labels = ["Allow once", "Dismiss (reject)"] → index 1 is Dismiss.
  stdin.write(DOWN);
  await wait();
  stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({ id: "fx3", body: { cancel: true } });
  expect(done).toContain("dismissed");
  unmount();
});

test("fx_permission: an { ok: false } response from the server surfaces 'already resolved'", async () => {
  let done = "";
  const req = {
    kind: "fx_permission", id: "fx4", taskId: "t1", runId: "r1", createdAt: 0,
    toolCall: { toolCallId: "tc4", title: "Write file", kind: "edit" },
    options: [{ optionId: "allow", name: "Allow once" }],
    mode: "ask",
  } as unknown as AnyRequest;
  const { stdin, unmount } = render(
    <AnswerOverlay
      client={fakeClient(req, () => {}, { fxOk: false })}
      taskId="t1"
      onDone={(m) => { done = m; }}
      onCancel={() => {}}
    />,
  );
  await wait();
  stdin.write(ENTER); // cursor at 0 -> "Allow once"
  await wait();
  expect(done).toBe("already resolved");
  unmount();
});

test("fx_permission: Esc closes the overlay without answering (interaction stays pending)", async () => {
  let captured: unknown = null;
  let cancelled = false;
  let done = "";
  const req = {
    kind: "fx_permission", id: "fx5", taskId: "t1", runId: "r1", createdAt: 0,
    toolCall: { toolCallId: "tc5", title: "Write file", kind: "edit" },
    options: [{ optionId: "allow", name: "Allow once" }],
    mode: "ask",
  } as unknown as AnyRequest;
  const { stdin, unmount } = render(
    <AnswerOverlay
      client={fakeClient(req, (a) => { captured = a; })}
      taskId="t1"
      onDone={(m) => { done = m; }}
      onCancel={() => { cancelled = true; }}
    />,
  );
  await wait();
  stdin.write(ESC);
  await wait();
  expect(cancelled).toBe(true);
  expect(captured).toBeNull();
  expect(done).toBe("");
  unmount();
});

test("fx_permission: zero options (defensive) renders only Dismiss, and arrow keys don't move past it", async () => {
  const req = {
    kind: "fx_permission", id: "fx6", taskId: "t1", runId: "r1", createdAt: 0,
    toolCall: { toolCallId: "tc6", title: "Mystery tool" },
    options: [],
    mode: "ask",
  } as unknown as AnyRequest;
  const { stdin, lastFrame, unmount } = render(
    <AnswerOverlay client={fakeClient(req, () => {})} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  expect(lastFrame() ?? "").toContain("Dismiss (reject)");
  // Cursor has nowhere to go but stays clamped at the single row — no crash.
  stdin.write(DOWN);
  await wait();
  stdin.write(DOWN);
  await wait();
  stdin.write(UP);
  await wait();
  stdin.write(UP);
  await wait();
  expect(lastFrame() ?? "").toContain("Dismiss (reject)");
  unmount();
});

test("cursor ask: Skip posts { skip: true } and a claude card has no Skip row", async () => {
  let captured: unknown = null;
  let done = "";
  const cursorReq = {
    kind: "ask_questions", id: "q-cursor", taskId: "t1", runId: "r1", createdAt: 0,
    source: "cursor",
    questions: [{ question: "Which option?", options: [{ label: "Alpha" }, { label: "Beta" }] }],
  } as unknown as AnyRequest;
  const cursorUi = render(
    <AnswerOverlay client={fakeClient(cursorReq, (a) => { captured = a; })} taskId="t1" onDone={(m) => { done = m; }} onCancel={() => {}} />,
  );
  await wait();
  expect(cursorUi.lastFrame() ?? "").toContain("Skip");
  cursorUi.stdin.write(DOWN);
  await wait();
  cursorUi.stdin.write(DOWN);
  await wait();
  cursorUi.stdin.write(DOWN);
  await wait();
  cursorUi.stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({ id: "q-cursor", answers: { skip: true } });
  expect(done).toBe("✓ skipped");
  cursorUi.unmount();

  const claudeReq = {
    kind: "ask_questions", id: "q-claude", taskId: "t1", runId: "r1", createdAt: 0,
    source: "scraper",
    questions: [{ question: "Pick", options: [{ label: "A" }] }],
  } as unknown as AnyRequest;
  const claudeUi = render(
    <AnswerOverlay client={fakeClient(claudeReq, () => {})} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  expect(claudeUi.lastFrame() ?? "").not.toContain("Skip");
  claudeUi.unmount();
});

test("cursor multi-select: an option plus typed text now submits both", async () => {
  let captured: unknown = null;
  let done = "";
  const req = {
    kind: "ask_questions", id: "q-multi-custom", taskId: "t1", runId: "r1", createdAt: 0,
    source: "cursor",
    questions: [{ question: "Which?", multiSelect: true, options: [{ label: "Alpha" }, { label: "Beta" }] }],
  } as unknown as AnyRequest;
  const { stdin } = render(
    <AnswerOverlay
      client={fakeClient(req, (a) => { captured = a; })}
      taskId="t1"
      onDone={(m) => { done = m; }}
      onCancel={() => {}}
    />,
  );
  await wait();
  stdin.write(SPACE); // toggle Alpha
  await wait();
  stdin.write(DOWN);
  await wait();
  stdin.write(DOWN); // Other
  await wait();
  stdin.write(SPACE); // toggle Other
  await wait();
  stdin.write(ENTER);
  await wait();
  stdin.write("typed");
  await wait();
  stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({ id: "q-multi-custom", answers: [{ selected: ["Alpha"], custom: "typed" }] });
  expect(done).toBe("✓ answered");
});

test("cursor custom-only is no longer refused", async () => {
  let captured: unknown = null;
  let done = "";
  const req = {
    kind: "ask_questions", id: "q-custom", taskId: "t1", runId: "r1", createdAt: 0,
    source: "cursor",
    questions: [{ question: "Which?", options: [{ label: "Alpha" }, { label: "Beta" }] }],
  } as unknown as AnyRequest;
  const { stdin, lastFrame } = render(
    <AnswerOverlay
      client={fakeClient(req, (a) => { captured = a; })}
      taskId="t1"
      onDone={(m) => { done = m; }}
      onCancel={() => {}}
    />,
  );
  await wait();
  stdin.write(DOWN);
  await wait();
  stdin.write(DOWN); // Other
  await wait();
  stdin.write(ENTER);
  await wait();
  stdin.write("typed");
  await wait();
  stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({ id: "q-custom", answers: [{ selected: [], custom: "typed" }] });
  expect(done).toBe("✓ answered");
  expect(lastFrame() ?? "").not.toContain("cannot accept");
});

test("an orchestrator's question: an open one takes text or Skip, and its text is escaped", async () => {
  let captured: unknown = null;
  const req = {
    kind: "ask_questions", id: "q-crew", taskId: "t1", runId: "r1", createdAt: 0,
    source: "crew",
    questions: [{ question: "Which one?", options: [{ label: "Al\u001b[2Jpha" }] }],
  } as unknown as AnyRequest;
  const ui = render(<AnswerOverlay client={fakeClient(req, (a) => { captured = a; })} taskId="t1" onDone={() => {}} onCancel={() => {}} />);
  await wait();
  expect(ui.lastFrame() ?? "").toContain("Al\\u001b[2Jpha");
  for (const key of [DOWN, DOWN, ENTER]) {
    ui.stdin.write(key);
    await wait();
  }
  expect(captured).toEqual({ id: "q-crew", answers: { skip: true } });
  ui.unmount();
});

test("cursor skip: a 400 leaves the overlay open", async () => {
  let done = "";
  const req = {
    kind: "ask_questions", id: "q-skip-400", taskId: "t1", runId: "r1", createdAt: 0,
    source: "cursor",
    questions: [{ question: "Which?", options: [{ label: "Alpha" }] }],
  } as unknown as AnyRequest;
  const client = {
    pendingInteractions: async () => [req],
    answerAskQuestions: async () => {
      throw new ApiError(400, { error: "run not found" }, "run not found");
    },
  } as unknown as AgetorClient;
  const { stdin, lastFrame } = render(
    <AnswerOverlay client={client} taskId="t1" onDone={(m) => { done = m; }} onCancel={() => {}} />,
  );
  await wait();
  stdin.write(DOWN); // Other
  await wait();
  stdin.write(DOWN); // Skip
  await wait();
  stdin.write(ENTER);
  await wait();
  expect(done).toBe("");
  expect(lastFrame() ?? "").toContain("run not found");
  expect(lastFrame() ?? "").toContain("Which?");
});

test("a cursor 400 leaves the overlay open", async () => {
  let done = "";
  const req = {
    kind: "ask_questions", id: "q-400", taskId: "t1", runId: "r1", createdAt: 0,
    source: "cursor",
    questions: [{ question: "Which?", options: [{ label: "Alpha" }] }],
  } as unknown as AnyRequest;
  const client = {
    pendingInteractions: async () => [req],
    answerAskQuestions: async () => {
      throw new ApiError(400, { error: "Cursor cannot accept a custom answer — pick an option" }, "Cursor cannot accept a custom answer — pick an option");
    },
  } as unknown as AgetorClient;
  const { stdin, lastFrame } = render(
    <AnswerOverlay client={client} taskId="t1" onDone={(m) => { done = m; }} onCancel={() => {}} />,
  );
  await wait();
  stdin.write(ENTER); // Alpha
  await wait();
  expect(done).toBe("");
  expect(lastFrame() ?? "").toContain("Cursor cannot accept a custom answer");
  expect(lastFrame() ?? "").toContain("Which?");
});

// ── OpenCode cards (docs/plans/opencode-server-driver.md T10) ─────────────

const ocPermission = {
  kind: "fx_permission", id: "oc-p", taskId: "t1", runId: "r1", createdAt: 0,
  toolCall: { toolCallId: "tc", title: "bash", kind: "execute" },
  options: [
    { optionId: "once", name: "Allow once" },
    { optionId: "always", name: "Always allow" },
    { optionId: "reject", name: "Reject" },
  ],
  mode: "ask", harness: "opencode", allowReason: true,
} as unknown as AnyRequest;

test("opencode permission: shows its own three options and no Dismiss row", async () => {
  const { lastFrame, unmount } = render(
    <AnswerOverlay client={fakeClient(ocPermission, () => {})} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  const frame = lastFrame() ?? "";
  expect(frame).toContain("Allow once");
  expect(frame).toContain("Reject");
  expect(frame).not.toContain("Dismiss");
  unmount();
});

test("opencode permission: Allow once posts { optionId: once } with no message", async () => {
  let captured: unknown = null;
  let done = "";
  const { stdin, unmount } = render(
    <AnswerOverlay client={fakeClient(ocPermission, (a) => { captured = a; })} taskId="t1" onDone={(m) => { done = m; }} onCancel={() => {}} />,
  );
  await wait();
  stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({ id: "oc-p", body: { optionId: "once" } });
  expect(done).toBe("✓ answered");
  unmount();
});

test("opencode permission: Reject asks for a reason and sends it with reject", async () => {
  let captured: unknown = null;
  let done = "";
  const ui = render(
    <AnswerOverlay client={fakeClient(ocPermission, (a) => { captured = a; })} taskId="t1" onDone={(m) => { done = m; }} onCancel={() => {}} />,
  );
  await wait();
  ui.stdin.write(DOWN);
  await wait();
  ui.stdin.write(DOWN);
  await wait();
  ui.stdin.write(ENTER);
  await wait();
  expect(ui.lastFrame() ?? "").toContain("skips this action and the agent continues");
  expect(ui.lastFrame() ?? "").not.toContain("stops");
  expect(captured).toBeNull();
  ui.stdin.write("use dry-run");
  await wait();
  ui.stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({ id: "oc-p", body: { optionId: "reject", message: "use dry-run" } });
  expect(done).toBe("✓ rejected with a reason");
  ui.unmount();
});

test("opencode permission: Reject with nothing typed sends a bare reject and says the agent continues", async () => {
  let captured: unknown = null;
  let done = "";
  const ui = render(
    <AnswerOverlay client={fakeClient(ocPermission, (a) => { captured = a; })} taskId="t1" onDone={(m) => { done = m; }} onCancel={() => {}} />,
  );
  await wait();
  ui.stdin.write(DOWN);
  await wait();
  ui.stdin.write(DOWN);
  await wait();
  ui.stdin.write(ENTER);
  await wait();
  ui.stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({ id: "oc-p", body: { optionId: "reject" } });
  expect(done).toBe("✓ rejected — the agent continues without it");
  ui.unmount();
});

test("opencode permission: Esc at the reason prompt goes back to the list without answering", async () => {
  let captured: unknown = null;
  const ui = render(
    <AnswerOverlay client={fakeClient(ocPermission, (a) => { captured = a; })} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  ui.stdin.write(DOWN);
  await wait();
  ui.stdin.write(DOWN);
  await wait();
  ui.stdin.write(ENTER);
  await wait();
  ui.stdin.write(ESC);
  await wait(80);
  expect(captured).toBeNull();
  expect(ui.lastFrame() ?? "").toContain("Always allow");
  ui.unmount();
});

const ocQuestion = (over: Record<string, unknown> = {}) =>
  ({
    kind: "ask_questions", id: "oc-q", taskId: "t1", runId: "r1", createdAt: 0,
    source: "opencode", delivery: "live", allowReason: true, allowCustom: true,
    questions: [{
      id: "scope", question: "Which scope?", allowCustom: true,
      options: [{ id: "narrow", label: "Same" }, { id: "wide", label: "Same" }],
    }],
    ...over,
  }) as unknown as AnyRequest;

test("opencode question: two options with one label submit the second one's id", async () => {
  let captured: unknown = null;
  const ui = render(
    <AnswerOverlay client={fakeClient(ocQuestion(), (a) => { captured = a; })} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  ui.stdin.write(DOWN);
  await wait();
  ui.stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({ id: "oc-q", answers: [{ selected: ["Same"], selectedOptionIds: ["wide"] }] });
  ui.unmount();
});

// A model-chosen option id can equal the picker's own sentinel strings.
const ocCollidingQuestion = (over: Record<string, unknown> = {}) =>
  ocQuestion({
    questions: [{
      id: "scope", question: "Which scope?", allowCustom: true, multiSelect: false,
      options: [{ id: "__agetor_custom__", label: "First" }, { label: "__opencode_skip__" }, { id: "__opencode_skip__", label: "Third" }],
      ...over,
    }],
  });

test("opencode question: an option whose id is the Other sentinel submits as that option (by position)", async () => {
  let captured: unknown = null;
  const ui = render(
    <AnswerOverlay client={fakeClient(ocCollidingQuestion(), (a) => { captured = a; })} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  ui.stdin.write(ENTER); // the first row, id "__agetor_custom__"
  await wait();
  expect(captured).toEqual({ id: "oc-q", answers: [{ selected: ["First"], selectedOptionIds: ["__agetor_custom__"] }] });
  ui.unmount();
});

test("opencode question: options named like the Skip sentinel are answers, not a skip", async () => {
  let captured: unknown = null;
  const ui = render(
    <AnswerOverlay client={fakeClient(ocCollidingQuestion(), (a) => { captured = a; })} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  ui.stdin.write(DOWN);
  await wait();
  ui.stdin.write(DOWN);
  await wait();
  ui.stdin.write(ENTER); // the third row, id "__opencode_skip__"
  await wait();
  expect(captured).toEqual({ id: "oc-q", answers: [{ selected: ["Third"], selectedOptionIds: ["__opencode_skip__"] }] });
  ui.unmount();
});

test("opencode question: multi-select with a sentinel-valued option keeps it and adds typed text", async () => {
  let captured: unknown = null;
  const ui = render(
    <AnswerOverlay client={fakeClient(ocCollidingQuestion({ multiSelect: true }), (a) => { captured = a; })} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  ui.stdin.write(" "); // toggle row 0 ("__agetor_custom__")
  await wait();
  ui.stdin.write(DOWN);
  await wait();
  ui.stdin.write(DOWN);
  await wait();
  ui.stdin.write(DOWN); // the Other row
  await wait();
  ui.stdin.write(" ");
  await wait();
  ui.stdin.write(ENTER);
  await wait();
  ui.stdin.write("extra");
  await wait();
  ui.stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({ id: "oc-q", answers: [{ selected: ["First"], selectedOptionIds: ["__agetor_custom__"], custom: "extra" }] });
  ui.unmount();
});

test("opencode question: Other takes typed text where allowCustom, and is absent where it is not", async () => {
  let captured: unknown = null;
  const ui = render(
    <AnswerOverlay client={fakeClient(ocQuestion(), (a) => { captured = a; })} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  expect(ui.lastFrame() ?? "").toContain("Other");
  ui.stdin.write(DOWN);
  await wait();
  ui.stdin.write(DOWN);
  await wait();
  ui.stdin.write(ENTER); // the Other row
  await wait();
  ui.stdin.write("something else");
  await wait();
  ui.stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({ id: "oc-q", answers: [{ selected: [], custom: "something else" }] });
  ui.unmount();

  const base = ocQuestion() as unknown as { questions: Array<Record<string, unknown>> };
  const noText = render(
    <AnswerOverlay
      client={fakeClient(ocQuestion({ allowCustom: false, questions: [{ ...base.questions[0], allowCustom: false }] }), () => {})}
      taskId="t1" onDone={() => {}} onCancel={() => {}}
    />,
  );
  await wait();
  const frame = noText.lastFrame() ?? "";
  expect(frame).not.toContain("Other");
  expect(frame).toContain("Skip");
  noText.unmount();
});

test("opencode question: Skip asks for a reason and sends { skip, message }; none sends a bare skip", async () => {
  let captured: unknown = null;
  let done = "";
  const ui = render(
    <AnswerOverlay client={fakeClient(ocQuestion(), (a) => { captured = a; })} taskId="t1" onDone={(m) => { done = m; }} onCancel={() => {}} />,
  );
  await wait();
  // rows: Same, Same, Other, Skip
  for (let i = 0; i < 3; i++) {
    ui.stdin.write(DOWN);
    await wait();
  }
  ui.stdin.write(ENTER);
  await wait();
  expect(ui.lastFrame() ?? "").toContain("Reason for skipping");
  ui.stdin.write("not needed");
  await wait();
  ui.stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({ id: "oc-q", answers: { skip: true, message: "not needed" } });
  expect(done).toBe("✓ skipped");
  ui.unmount();

  captured = null;
  const bare = render(
    <AnswerOverlay client={fakeClient(ocQuestion(), (a) => { captured = a; })} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  for (let i = 0; i < 3; i++) {
    bare.stdin.write(DOWN);
    await wait();
  }
  bare.stdin.write(ENTER);
  await wait();
  bare.stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({ id: "oc-q", answers: { skip: true } });
  bare.unmount();
});

test("opencode question: card text with control characters is shown escaped", async () => {
  const base = ocQuestion() as unknown as { questions: Array<Record<string, unknown>> };
  const ui = render(
    <AnswerOverlay
      client={fakeClient(ocQuestion({ questions: [{ ...base.questions[0], question: "Which\u001b[2J scope?" }] }), () => {})}
      taskId="t1" onDone={() => {}} onCancel={() => {}}
    />,
  );
  await wait();
  const frame = ui.lastFrame() ?? "";
  expect(frame).not.toContain("\u001b[2J");
  expect(frame).toContain("\\u001b");
  ui.unmount();
});

// ── Claude host cards (`tmux_prompt`, the kept card kind) ──

test("a Claude card: its choices are the rows, Enter sends the chosen { key } and the last row sends { reject:true }", async () => {
  let captured: unknown = null;
  let done = "";
  const req = {
    kind: "tmux_prompt", id: "pe", taskId: "t1", runId: "r1", paneText: "Allow this command?",
    choices: [{ key: "1", label: "Yes" }, { key: "2", label: "No" }],
  } as unknown as AnyRequest;
  const first = render(
    <AnswerOverlay client={fakeClient(req, (a) => { captured = a; })} taskId="t1" onDone={(m) => { done = m; }} onCancel={() => {}} />,
  );
  await wait();
  expect(first.lastFrame()).toContain("Yes");
  expect(first.lastFrame()).toContain("Reject / Esc");
  first.stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({ id: "pe", body: { key: "1" } });
  expect(done).toBe("✓ answered");

  const second = render(
    <AnswerOverlay client={fakeClient(req, (a) => { captured = a; })} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  second.stdin.write(DOWN);
  second.stdin.write(DOWN);
  await wait();
  second.stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({ id: "pe", body: { reject: true } });
});

test("a Claude card: a 409 shows the prompt-changed sentence; Esc closes without answering", async () => {
  let done = "";
  const req = {
    kind: "tmux_prompt", id: "pe3", taskId: "t1", runId: "r1", paneText: "Allow this command?",
    choices: [{ key: "1", label: "Yes" }],
  } as unknown as AnyRequest;
  const client = {
    pendingInteractions: async () => [req],
    answerTmuxPrompt: async () => {
      throw new ApiError(409, { error: "x" }, "x");
    },
  } as unknown as AgetorClient;
  const first = render(<AnswerOverlay client={client} taskId="t1" onDone={(m) => { done = m; }} onCancel={() => {}} />);
  await wait();
  first.stdin.write(ENTER);
  await wait();
  expect(done).toBe("! the prompt changed — run `agetor answer` again");
  let cancelled = false;
  const second = render(<AnswerOverlay client={client} taskId="t1" onDone={() => {}} onCancel={() => { cancelled = true; }} />);
  await wait();
  second.stdin.write(ESC);
  await wait(120);
  expect(cancelled).toBe(true);
});

// An Antigravity elicitation card: the OpenCode form shape, with no reason.
const agyQuestion = (question: Record<string, unknown> = {}) =>
  ({
    kind: "ask_questions", id: "agy-q", taskId: "t1", runId: "r1", createdAt: 0,
    source: "antigravity", delivery: "live", allowReason: false, allowCustom: false,
    questions: [{
      id: "q1", question: "Which color?", multiSelect: false, allowCustom: false,
      options: [{ id: "1", label: "Same" }, { id: "2", label: "Same" }],
      ...question,
    }],
  }) as unknown as AnyRequest;

test("antigravity question: submits the picked option's id, with no Other row where it takes no text", async () => {
  let captured: unknown = null;
  const ui = render(
    <AnswerOverlay client={fakeClient(agyQuestion(), (a) => { captured = a; })} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  expect(ui.lastFrame()).toContain("Skip");
  expect(ui.lastFrame()).not.toContain("Other");
  ui.stdin.write(DOWN);
  await wait();
  ui.stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({ id: "agy-q", answers: [{ selected: ["Same"], selectedOptionIds: ["2"] }] });
  ui.unmount();
});

test("antigravity question: the Other row sends typed text", async () => {
  let captured: unknown = null;
  const ui = render(
    <AnswerOverlay client={fakeClient(agyQuestion({ allowCustom: true }), (a) => { captured = a; })} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  ui.stdin.write(DOWN);
  await wait();
  ui.stdin.write(DOWN);
  await wait();
  ui.stdin.write(ENTER);
  await wait();
  ui.stdin.write("teal");
  await wait();
  ui.stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({ id: "agy-q", answers: [{ selected: [], custom: "teal" }] });
  ui.unmount();
});

test("antigravity question: Skip posts at once, asking for no reason", async () => {
  let captured: unknown = null;
  let done = "";
  const ui = render(
    <AnswerOverlay client={fakeClient(agyQuestion(), (a) => { captured = a; })} taskId="t1" onDone={(m) => { done = m; }} onCancel={() => {}} />,
  );
  await wait();
  ui.stdin.write(DOWN);
  await wait();
  ui.stdin.write(DOWN);
  await wait();
  ui.stdin.write(ENTER);
  await wait();
  expect(captured).toEqual({ id: "agy-q", answers: { skip: true } });
  expect(done).toBe("✓ skipped");
  ui.unmount();
});

test("antigravity question: card text and a refusal's message are escaped", async () => {
  const client = {
    pendingInteractions: async () => [
      agyQuestion({ question: "Q\u001b[2J?", options: [{ id: "1", label: "Red\u001b[2J" }] }),
    ],
    answerAskQuestions: async () => {
      throw new ApiError(400, { error: "x" }, "bad answer for \"q\u001b[2J\"");
    },
  } as unknown as AgetorClient;
  const ui = render(<AnswerOverlay client={client} taskId="t1" onDone={() => {}} onCancel={() => {}} />);
  await wait();
  // Ink drops a raw sequence on its own, so look for the escaped spelling.
  expect(ui.lastFrame()).toContain("Q\\u001b[2J?");
  expect(ui.lastFrame()).toContain("Red\\u001b[2J");
  ui.stdin.write(ENTER);
  await wait();
  expect(ui.lastFrame()).toContain('bad answer for "q\\u001b[2J"');
  ui.unmount();
});

// ── Notes: `n` on an option (docs/plans/claude-answer-notes.md T6) ─────────

const claudeQuestion = (over: Record<string, unknown> = {}) => ({
  kind: "ask_questions", id: "q-note", taskId: "t1", runId: "r1", createdAt: 0,
  source: "scraper",
  questions: [{ question: "Which shade?", options: [{ label: "Red" }, { label: "Blue" }, { label: "Green" }] }],
  ...over,
}) as unknown as AnyRequest;

function mount(req: AnyRequest, opts: { fxOk?: boolean } = {}) {
  const seen: { captured: unknown; done: string; cancelled: boolean } = { captured: null, done: "", cancelled: false };
  const ui = render(
    <AnswerOverlay
      client={fakeClient(req, (a) => { seen.captured = a; }, opts)}
      taskId="t1"
      onDone={(m) => { seen.done = m; }}
      onCancel={() => { seen.cancelled = true; }}
    />,
  );
  return { ...ui, seen };
}

test("n on an option: the note box opens for it and Enter sends the option and the note together", async () => {
  const { stdin, lastFrame, seen } = mount(claudeQuestion());
  await wait();
  stdin.write(DOWN); // Blue
  await wait();
  stdin.write("n");
  await wait();
  // The box is open for Blue, and nothing was sent.
  expect(lastFrame() ?? "").toContain("Note for Blue");
  expect(seen.captured).toBeNull();
  stdin.write("a darker shade");
  await wait();
  stdin.write(ENTER);
  await wait();
  expect(seen.captured).toEqual({ id: "q-note", answers: [{ selected: ["Blue"], custom: "a darker shade" }] });
  expect(JSON.stringify(seen.captured)).not.toContain("Notes:");
  expect(seen.done).toBe("✓ answered");
});

test("n: typing a letter n inside the note box types it, and Esc returns to the list without answering", async () => {
  const { stdin, lastFrame, seen } = mount(claudeQuestion());
  await wait();
  stdin.write("n");
  await wait();
  stdin.write("no n");
  await wait();
  expect(lastFrame() ?? "").toContain("no n");
  stdin.write(ESC);
  await wait();
  const frame = lastFrame() ?? "";
  expect(frame).toContain("Red");
  expect(frame).toContain("Green");
  expect(frame).not.toContain("Note for");
  expect(seen.cancelled).toBe(false); // Esc left the box, not the overlay
  expect(seen.captured).toBeNull();
  // Back on the list: Enter now answers the highlighted option with no note.
  stdin.write(ENTER);
  await wait();
  expect(seen.captured).toEqual({ id: "q-note", answers: [{ selected: ["Red"] }] });
});

test("n: an empty note box goes back to the list on Enter", async () => {
  const { stdin, lastFrame, seen } = mount(claudeQuestion());
  await wait();
  stdin.write("n");
  await wait();
  stdin.write(ENTER);
  await wait();
  expect(lastFrame() ?? "").not.toContain("Note for");
  expect(seen.captured).toBeNull();
});

test("n does nothing on the Other row, and nothing on Skip", async () => {
  const req = claudeQuestion({
    source: "cursor",
    questions: [{ question: "Which?", options: [{ label: "Alpha" }] }],
  });
  const { stdin, lastFrame, seen } = mount(req);
  await wait();
  stdin.write(DOWN); // ✎ Other
  await wait();
  stdin.write("n");
  await wait();
  expect(lastFrame() ?? "").not.toContain("Note for");
  stdin.write(DOWN); // Skip
  await wait();
  stdin.write("n");
  await wait();
  expect(lastFrame() ?? "").not.toContain("Note for");
  // Positive control: the same keys on an option do open the box.
  stdin.write(UP);
  await wait();
  stdin.write(UP); // Alpha
  await wait();
  stdin.write("n");
  await wait();
  expect(lastFrame() ?? "").toContain("Note for Alpha");
  expect(seen.captured).toBeNull();
});

test("n does nothing on a form question that takes no typed text", async () => {
  const req = {
    kind: "ask_questions", id: "oc-q", taskId: "t1", runId: "r1", createdAt: 0,
    source: "opencode", delivery: "live", allowReason: true, allowCustom: false,
    questions: [{ id: "k", question: "Which?", allowCustom: false, options: [{ id: "a", label: "Same" }] }],
  } as unknown as AnyRequest;
  const { stdin, lastFrame } = mount(req);
  await wait();
  expect(lastFrame() ?? "").not.toContain("n note");
  stdin.write("n");
  await wait();
  expect(lastFrame() ?? "").not.toContain("Note for");
  // Positive control: the same question with text allowed opens it.
  const withText = {
    ...(req as unknown as Record<string, unknown>),
    allowCustom: true,
    questions: [{ id: "k", question: "Which?", allowCustom: true, options: [{ id: "a", label: "Same" }] }],
  } as unknown as AnyRequest;
  const second = mount(withText);
  await wait();
  expect(second.lastFrame() ?? "").toContain("n note");
  second.stdin.write("n");
  await wait();
  expect(second.lastFrame() ?? "").toContain("Note for Same");
});

test("the key hint lists n note only where it works", async () => {
  const req = claudeQuestion({ source: "cursor", questions: [{ question: "Which?", options: [{ label: "Alpha" }] }] });
  const { stdin, lastFrame } = mount(req);
  await wait();
  expect(lastFrame() ?? "").toContain("n note"); // on an option
  stdin.write(DOWN); // Other
  await wait();
  expect(lastFrame() ?? "").not.toContain("n note");
  stdin.write(DOWN); // Skip
  await wait();
  expect(lastFrame() ?? "").not.toContain("n note");
});

test("form card: n on an option sends its id, label and the note in one answer", async () => {
  const req = {
    kind: "ask_questions", id: "oc-q", taskId: "t1", runId: "r1", createdAt: 0,
    source: "opencode", delivery: "live", allowReason: true, allowCustom: true,
    questions: [{ id: "k", question: "Which?", allowCustom: true, options: [{ id: "a", label: "Same" }, { id: "b", label: "Same" }] }],
  } as unknown as AnyRequest;
  const { stdin, seen } = mount(req);
  await wait();
  stdin.write(DOWN); // the second "Same"
  await wait();
  stdin.write("n");
  await wait();
  stdin.write("only the api");
  await wait();
  stdin.write(ENTER);
  await wait();
  expect(seen.captured).toEqual({
    id: "oc-q",
    answers: [{ selected: ["Same"], selectedOptionIds: ["b"], custom: "only the api" }],
  });
});

test("multiple choice: n sends the ticked rows plus the highlighted one, with the text", async () => {
  const req = claudeQuestion({
    questions: [{ question: "Toppings?", multiSelect: true, options: [{ label: "Ham" }, { label: "Cheese" }, { label: "Olives" }] }],
  });
  const { stdin, lastFrame, seen } = mount(req);
  await wait();
  stdin.write(SPACE); // tick Ham
  await wait();
  stdin.write(DOWN);
  await wait();
  stdin.write(DOWN); // highlight Olives, not ticked
  await wait();
  stdin.write("n");
  await wait();
  expect(lastFrame() ?? "").toContain("Note for Ham, Olives");
  stdin.write("no onions");
  await wait();
  stdin.write(ENTER);
  await wait();
  expect(seen.captured).toEqual({ id: "q-note", answers: [{ selected: ["Ham", "Olives"], custom: "no onions" }] });
});

test("multiple choice: n on an already ticked row does not repeat it", async () => {
  const req = claudeQuestion({
    questions: [{ question: "Toppings?", multiSelect: true, options: [{ label: "Ham" }, { label: "Cheese" }] }],
  });
  const { stdin, seen } = mount(req);
  await wait();
  stdin.write(SPACE); // tick Ham, still highlighted
  await wait();
  stdin.write("n");
  await wait();
  stdin.write("extra");
  await wait();
  stdin.write(ENTER);
  await wait();
  expect(seen.captured).toEqual({ id: "q-note", answers: [{ selected: ["Ham"], custom: "extra" }] });
});

test("a note on the first of two questions moves on; the answer goes out once, with both", async () => {
  const req = claudeQuestion({
    questions: [
      { question: "Shade?", options: [{ label: "Red" }] },
      { question: "Size?", options: [{ label: "Large" }] },
    ],
  });
  const { stdin, lastFrame, seen } = mount(req);
  await wait();
  stdin.write("n");
  await wait();
  stdin.write("darker");
  await wait();
  stdin.write(ENTER);
  await wait();
  expect(seen.captured).toBeNull();
  expect(lastFrame() ?? "").toContain("Question 2/2");
  expect(lastFrame() ?? "").not.toContain("Note for"); // the box does not carry over
  stdin.write(ENTER); // Large, no note
  await wait();
  expect(seen.captured).toEqual({
    id: "q-note",
    answers: [{ selected: ["Red"], custom: "darker" }, { selected: ["Large"] }],
  });
});

test("an answer refused by the core still closes with 'answer failed'", async () => {
  const req = claudeQuestion();
  let done = "";
  const client = {
    pendingInteractions: async () => [req],
    answerAskQuestions: async () => ({ ok: false }),
  } as unknown as AgetorClient;
  const { stdin } = render(<AnswerOverlay client={client} taskId="t1" onDone={(m) => { done = m; }} onCancel={() => {}} />);
  await wait();
  stdin.write(ENTER);
  await wait();
  expect(done).toBe("answer failed");
});

test("n on a Claude host card or an fx card does nothing", async () => {
  const req = {
    kind: "fx_permission", id: "fx-n", taskId: "t1", runId: "r1", createdAt: 0,
    toolCall: { toolCallId: "tc", title: "Write", kind: "edit" },
    options: [{ optionId: "allow", name: "Allow once" }],
    mode: "ask",
  } as unknown as AnyRequest;
  const { stdin, lastFrame, seen } = mount(req);
  await wait();
  stdin.write("n");
  await wait();
  expect(lastFrame() ?? "").not.toContain("Note for");
  expect(lastFrame() ?? "").not.toContain("n note");
  expect(seen.captured).toBeNull();
  stdin.write(ENTER); // still answers normally
  await wait();
  expect(seen.captured).toEqual({ id: "fx-n", body: { optionId: "allow" } });
});

test("a note over the length limit stays in the box on its own question; shortened, it moves on", async () => {
  const q = (question: string, label: string) => ({ question, allowCustom: true, options: [{ id: label, label }] });
  // 4096 fits a Cursor card; a form card also counts the option (`Red. Notes: ` is 12 characters).
  for (const [source, max] of [["cursor", 4096], ["opencode", 4084]] as const) {
    const { stdin, lastFrame, seen, unmount } = mount(claudeQuestion({ source, questions: [q("First?", "Red"), q("Second?", "Blue")] }));
    await wait();
    stdin.write("n");
    await wait();
    stdin.write("x".repeat(max + 1));
    await wait();
    stdin.write(ENTER);
    await wait();
    expect(lastFrame() ?? "").toContain("Question 1/2");
    expect(lastFrame() ?? "").toContain("Note for Red");
    expect(lastFrame() ?? "").toContain("Too long: 4097");
    stdin.write("\x7f"); // one character less
    await wait();
    expect(lastFrame() ?? "").not.toContain("Too long");
    stdin.write(ENTER);
    await wait();
    expect(lastFrame() ?? "").toContain("Question 2/2");
    stdin.write(ENTER);
    await wait();
    const sent = seen.captured as { answers: Array<{ custom?: string }> };
    expect(sent.answers.map((a) => a.custom?.length)).toEqual([max, undefined]);
    unmount();
  }
});

// S33: a folder-trust card lists every folder the user is trusting; the overlay used to show the last two lines of it.
const trustText = [
  "Agetor wants Claude to work in these folders. Trust them?",
  "",
  "/Users/me/projects/alpha",
  "/Users/me/projects/beta",
  "/Users/me/projects/gamma",
  "/Users/me/projects/delta",
  "",
  "Claude can read, edit and run commands in a folder you trust.",
].join("\n");

test("claude host card: the whole card text is shown, not its last two lines", async () => {
  const req = {
    kind: "tmux_prompt", id: "trust1", taskId: "t1", runId: "r1", paneText: trustText,
    choices: [{ key: "1", label: "Trust" }, { key: "2", label: "Don't trust" }],
  } as unknown as AnyRequest;
  const { lastFrame } = render(
    <AnswerOverlay client={fakeClient(req, () => {})} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  const frame = lastFrame() ?? "";
  for (const line of trustText.split("\n").filter(Boolean)) expect(frame).toContain(line);
  expect(frame).not.toContain("PgUp/PgDn"); // it fits: nothing to scroll
});

test("claude host card: a card text taller than the window scrolls with PgDn and PgUp, and the options stay answerable", async () => {
  const folders = Array.from({ length: 60 }, (_, i) => `/Users/me/projects/folder-${String(i).padStart(2, "0")}`);
  let captured: unknown = null;
  const req = {
    kind: "tmux_prompt", id: "trust2", taskId: "t1", runId: "r1", paneText: folders.join("\n"),
    choices: [{ key: "1", label: "Trust" }, { key: "2", label: "Don't trust" }],
  } as unknown as AnyRequest;
  const { stdin, lastFrame } = render(
    <AnswerOverlay client={fakeClient(req, (a) => { captured = a; })} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  expect(lastFrame()).toContain("folder-00");
  expect(lastFrame()).not.toContain("folder-59");
  expect(lastFrame()).toContain("PgUp/PgDn to scroll");
  for (let i = 0; i < 20; i++) stdin.write(ESC + "[6~"); // PgDn, well past the end
  await wait();
  expect(lastFrame()).toContain("folder-59");
  expect(lastFrame()).not.toContain("folder-00");
  stdin.write(ESC + "[5~"); // PgUp
  await wait();
  expect(lastFrame()).not.toContain("folder-59");
  stdin.write(ENTER); // the cursor is still on "Trust"
  await wait();
  expect(captured).toEqual({ id: "trust2", body: { key: "1" } });
});

test("claude host card: control characters in the card text are escaped", async () => {
  const req = {
    kind: "tmux_prompt", id: "trust3", taskId: "t1", runId: "r1", paneText: "/tmp/evil\u001b[31mred\n/tmp/ok",
    choices: [{ key: "1", label: "Trust" }, { key: "2", label: "Don't trust" }],
  } as unknown as AnyRequest;
  const { lastFrame } = render(
    <AnswerOverlay client={fakeClient(req, () => {})} taskId="t1" onDone={() => {}} onCancel={() => {}} />,
  );
  await wait();
  expect(lastFrame()).not.toContain("\u001b[31m");
  expect(lastFrame()).toContain("/tmp/ok");
});
