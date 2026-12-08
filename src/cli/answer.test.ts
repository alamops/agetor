import { test, expect, mock, afterAll } from "bun:test";
import { ApiError, type AgetorClient } from "./api-client.ts";
import type { FxPermissionRequest } from "../bun/interactions.ts";

/**
 * `answerFx` (in commands/answer.ts) isn't exported — only `cmdAnswer` is —
 * and it drives `@clack/prompts` directly plus reaches for a client via
 * `getClient(flags)` internally rather than accepting one as a parameter. To
 * exercise it without modifying commands/answer.ts (test-files-only scope),
 * this suite mocks its three module dependencies (`./context.ts` for
 * `getClient`, `./output.ts` for the `isTTY` guard, and `@clack/prompts` for
 * the interactive prompt) and drives the real `cmdAnswer` end to end with a
 * fake AgetorClient that has exactly one pending fx_permission interaction.
 *
 * Each mocked module is snapshotted before mocking and restored in
 * `afterAll` — `mock.module` overwrites the module record in place (Bun's
 * documented behavior for already-loaded modules), and other test files in
 * the same `bun test` process import these same modules.
 */

import * as realContext from "./context.ts";
import * as realOutput from "./output.ts";
import * as realClack from "@clack/prompts";

const realContextSnapshot = { ...realContext };
const realOutputSnapshot = { ...realOutput };
const realClackSnapshot = { ...realClack };

let currentClient: AgetorClient | null = null;

type SelectOption = { value: unknown; label: string };
type SelectImpl = (opts: { message: string; options: SelectOption[] }) => Promise<unknown>;

let selectImpl: SelectImpl = async () => {
  throw new Error("select() not stubbed for this test");
};
let multiselectImpl: SelectImpl = async () => {
  throw new Error("multiselect() not stubbed for this test");
};
const notes: string[] = [];
type TextImpl = (opts: { message: string }) => Promise<unknown>;
let textImpl: TextImpl = async () => {
  throw new Error("text() not stubbed for this test");
};
type PasswordImpl = (opts: { message: string; validate?: (v: string) => string | undefined }) => Promise<unknown>;
let passwordImpl: PasswordImpl = async () => {
  throw new Error("password() not stubbed for this test");
};
const cancelCalls: string[] = [];
const CANCEL = Symbol("cancel");
const outputs: string[] = [];

void mock.module("./context.ts", () => ({
  ...realContextSnapshot,
  getClient: async () => {
    if (!currentClient) throw new Error("no fake client set for this test");
    return currentClient;
  },
}));

void mock.module("./output.ts", () => ({
  ...realOutputSnapshot,
  isTTY: true, // bypass cmdAnswer's "needs an interactive terminal" guard
  c: {
    dim: (s: string) => s,
    bold: (s: string) => s,
    red: (s: string) => s,
    green: (s: string) => s,
    yellow: (s: string) => s,
    cyan: (s: string) => s,
    gray: (s: string) => s,
    magenta: (s: string) => s,
    blue: (s: string) => s,
  },
  out: (msg = "") => {
    outputs.push(msg);
  },
}));

void mock.module("@clack/prompts", () => ({
  ...realClackSnapshot,
  select: async (opts: { message: string; options: SelectOption[] }) => selectImpl(opts),
  multiselect: async (opts: { message: string; options: SelectOption[] }) => multiselectImpl(opts),
  text: async (opts: { message: string }) => textImpl(opts),
  password: async (opts: { message: string; validate?: (v: string) => string | undefined }) => passwordImpl(opts),
  isCancel: (v: unknown) => v === CANCEL,
  cancel: (msg?: string) => {
    cancelCalls.push(msg ?? "");
  },
  note: (message: string) => {
    notes.push(message);
  },
}));

afterAll(() => {
  void mock.module("./context.ts", () => realContextSnapshot);
  void mock.module("./output.ts", () => realOutputSnapshot);
  void mock.module("@clack/prompts", () => realClackSnapshot);
});

const { cmdAnswer } = await import("./commands/answer.ts");

function fxReq(overrides: Partial<FxPermissionRequest> = {}): FxPermissionRequest {
  return {
    kind: "fx_permission",
    id: "fx1",
    taskId: "t1",
    runId: "r1",
    createdAt: 0,
    toolCall: { toolCallId: "tc1", title: "Write file", kind: "edit" },
    options: [
      { optionId: "opt-allow", name: "Allow once" },
      { optionId: "opt-always", name: "Allow always" },
    ],
    mode: "ask",
    ...overrides,
  } as FxPermissionRequest;
}

function makeClient(
  req: FxPermissionRequest,
  answerResult: { ok: boolean } = { ok: true },
): { client: AgetorClient; calls: Array<{ id: string; body: unknown }> } {
  const calls: Array<{ id: string; body: unknown }> = [];
  const client = {
    listTasks: async () => [{ id: "t1", title: "T" }],
    pendingInteractions: async () => [req],
    answerFxPermission: async (id: string, body: unknown) => {
      calls.push({ id, body });
      return answerResult;
    },
  } as unknown as AgetorClient;
  return { client, calls };
}

const flags = { json: false, plain: true, noDaemon: true } as unknown as Parameters<typeof cmdAnswer>[1];

test("answerFx (via cmdAnswer): picking an option posts { optionId }", async () => {
  outputs.length = 0;
  const req = fxReq();
  const { client, calls } = makeClient(req);
  currentClient = client;
  selectImpl = async (opts) => opts.options[0]!.value; // pick "Allow once"
  await cmdAnswer(["t1"], flags);
  expect(calls).toEqual([{ id: "fx1", body: { optionId: "opt-allow" } }]);
});

test("a pipeline parent's cards say whether a step task or a helper task asks", async () => {
  outputs.length = 0;
  const { client } = makeClient(fxReq());
  currentClient = {
    ...client,
    pendingInteractions: async () => [
      fxReq({ id: "a", taskId: "step-task-1" }),
      fxReq({ id: "b", taskId: "helper-task-1" }),
      fxReq({ id: "c", taskId: "unlisted-task-1" }),
    ],
    getPipelineRun: async () => ({
      task: { id: "t1" },
      steps: [{ id: "step-task-1" }, { id: "helper-task-1", helperOfTaskId: "step-task-1" }],
    }),
  } as unknown as AgetorClient;
  selectImpl = async (opts) => opts.options[0]!.value;
  await cmdAnswer(["t1"], flags);
  expect(outputs.filter((line) => line.startsWith("↳ on"))).toEqual([
    "↳ on step task step-tas",
    "↳ on helper task helper-t",
    "↳ on task unlisted",
  ]);
});

test("answerFx (via cmdAnswer): picking Dismiss posts { cancel: true }", async () => {
  outputs.length = 0;
  const req = fxReq();
  const { client, calls } = makeClient(req);
  currentClient = client;
  selectImpl = async (opts) => opts.options.find((o) => o.label === "Dismiss (reject)")!.value;
  await cmdAnswer(["t1"], flags);
  expect(calls).toEqual([{ id: "fx1", body: { cancel: true } }]);
});

test("answerFx (via cmdAnswer): isCancel aborts without posting — interaction stays pending", async () => {
  outputs.length = 0;
  cancelCalls.length = 0;
  const req = fxReq();
  const { client, calls } = makeClient(req);
  currentClient = client;
  selectImpl = async () => CANCEL;
  await cmdAnswer(["t1"], flags);
  expect(calls).toEqual([]); // never posted — the interaction is left pending
  expect(cancelCalls.length).toBeGreaterThan(0);
});

test("cursor skip: a 400 is printed and does not throw", async () => {
  outputs.length = 0;
  const req = {
    kind: "ask_questions",
    id: "q1",
    taskId: "t1",
    runId: "r1",
    createdAt: 0,
    source: "cursor",
    questions: [{ question: "Which?", options: [{ label: "Alpha" }] }],
  };
  currentClient = {
    listTasks: async () => [{ id: "t1", title: "T" }],
    pendingInteractions: async () => [req],
    answerAskQuestions: async () => {
      throw new ApiError(400, { error: "run not found" }, "run not found");
    },
  } as unknown as AgetorClient;
  selectImpl = async (opts) => opts.options.find((o) => o.label === "Skip")!.value;
  await cmdAnswer(["t1"], flags);
  expect(outputs.some((line) => line.includes("run not found"))).toBe(true);
  expect(outputs.some((line) => line.includes("skipped"))).toBe(false);
});

test("answerFx (via cmdAnswer): { ok: false } from the server prints 'already resolved'", async () => {
  outputs.length = 0;
  const req = fxReq();
  const { client, calls } = makeClient(req, { ok: false });
  currentClient = client;
  selectImpl = async (opts) => opts.options[0]!.value;
  await cmdAnswer(["t1"], flags);
  expect(calls).toEqual([{ id: "fx1", body: { optionId: "opt-allow" } }]);
  expect(outputs.some((line) => line.includes("already resolved"))).toBe(true);
});

// ── OpenCode cards (docs/plans/opencode-server-driver.md T10) ─────────────

function ocPermReq(overrides: Partial<FxPermissionRequest> = {}): FxPermissionRequest {
  return fxReq({
    id: "oc1",
    harness: "opencode",
    allowReason: true,
    toolCall: { toolCallId: "tc1", title: "bash", kind: "execute", rawInput: { command: "rm -rf build" } },
    options: [
      { optionId: "once", name: "Allow once", kind: "allow_once" },
      { optionId: "always", name: "Always allow", kind: "allow_always" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ],
    ...overrides,
  });
}

const pickLabel = (label: string): SelectImpl => async (opts) => opts.options.find((o) => o.label === label)!.value;

test("opencode permission: Reject with --reason posts { optionId: reject, message } and asks nothing", async () => {
  outputs.length = 0;
  const { client, calls } = makeClient(ocPermReq());
  currentClient = client;
  selectImpl = pickLabel("Reject");
  textImpl = async () => {
    throw new Error("must not ask for a reason when --reason was given");
  };
  await cmdAnswer(["t1", "--reason", "too risky"], flags);
  expect(calls).toEqual([{ id: "oc1", body: { optionId: "reject", message: "too risky" } }]);
  expect(outputs.some((l) => l.includes("turn stops"))).toBe(false);
});

test("opencode permission: the list is the card's own three options, with no Dismiss row", async () => {
  outputs.length = 0;
  const { client } = makeClient(ocPermReq());
  currentClient = client;
  let labels: string[] = [];
  selectImpl = async (opts) => {
    labels = opts.options.map((o) => o.label);
    return CANCEL;
  };
  await cmdAnswer(["t1"], flags);
  expect(labels).toEqual(["Allow once", "Always allow", "Reject"]);
});

test("opencode permission: Reject with no --reason asks for one; typing it sends it", async () => {
  outputs.length = 0;
  const { client, calls } = makeClient(ocPermReq());
  currentClient = client;
  selectImpl = pickLabel("Reject");
  const asked: string[] = [];
  textImpl = async (opts) => {
    asked.push(opts.message);
    return "  use the dry-run flag  ";
  };
  await cmdAnswer(["t1"], flags);
  expect(asked.length).toBe(1);
  expect(asked[0]).toContain("skips");
  expect(asked[0]).not.toContain("stops");
  expect(calls).toEqual([{ id: "oc1", body: { optionId: "reject", message: "use the dry-run flag" } }]);
});

test("opencode permission: Reject with an empty reason sends none and says the agent continues", async () => {
  outputs.length = 0;
  const { client, calls } = makeClient(ocPermReq());
  currentClient = client;
  selectImpl = pickLabel("Reject");
  textImpl = async () => "";
  await cmdAnswer(["t1"], flags);
  expect(calls).toEqual([{ id: "oc1", body: { optionId: "reject" } }]);
  expect(outputs.some((l) => l.includes("action is skipped and the agent continues"))).toBe(true);
  expect(outputs.some((l) => l.includes("turn stops"))).toBe(false);
});

test("opencode permission: Esc at the reason prompt posts nothing", async () => {
  outputs.length = 0;
  cancelCalls.length = 0;
  const { client, calls } = makeClient(ocPermReq());
  currentClient = client;
  selectImpl = pickLabel("Reject");
  textImpl = async () => CANCEL;
  await cmdAnswer(["t1"], flags);
  expect(calls).toEqual([]);
  expect(cancelCalls.length).toBeGreaterThan(0);
});

test("opencode permission: --reason with Allow once or Always allow is an error and posts nothing", async () => {
  for (const label of ["Allow once", "Always allow"]) {
    const { client, calls } = makeClient(ocPermReq());
    currentClient = client;
    selectImpl = pickLabel(label);
    await expect(cmdAnswer(["t1", "--reason", "because"], flags)).rejects.toThrow(
      "--reason can only be used when rejecting",
    );
    expect(calls).toEqual([]);
  }
});

test("opencode permission: Allow once without --reason posts { optionId: once }", async () => {
  const { client, calls } = makeClient(ocPermReq());
  currentClient = client;
  selectImpl = pickLabel("Allow once");
  await cmdAnswer(["t1"], flags);
  expect(calls).toEqual([{ id: "oc1", body: { optionId: "once" } }]);
});

test("--reason on a non-OpenCode card is refused before any prompt", async () => {
  const { client, calls } = makeClient(fxReq());
  currentClient = client;
  selectImpl = async () => {
    throw new Error("must not prompt");
  };
  await expect(cmdAnswer(["t1", "--reason", "x"], flags)).rejects.toThrow("only to an OpenCode permission");
  expect(calls).toEqual([]);
});

test("a fx card still shows its Dismiss row and ignores the OpenCode path", async () => {
  const { client, calls } = makeClient(fxReq());
  currentClient = client;
  selectImpl = pickLabel("Dismiss (reject)");
  await cmdAnswer(["t1"], flags);
  expect(calls).toEqual([{ id: "fx1", body: { cancel: true } }]);
});

test("opencode permission: control characters in the title and raw input print escaped", async () => {
  outputs.length = 0;
  const { client } = makeClient(
    ocPermReq({ toolCall: { toolCallId: "tc1", title: "bash\u001b[2J", kind: "execute", rawInput: { command: "echo \u001b[31m" } } }),
  );
  currentClient = client;
  selectImpl = async () => CANCEL;
  await cmdAnswer(["t1"], flags);
  const printed = outputs.join("\n");
  expect(printed).not.toContain("\u001b");
  expect(printed).toContain("\\u001b");
});

function ocAskReq(over: Record<string, unknown> = {}) {
  return {
    kind: "ask_questions",
    id: "oq1",
    taskId: "t1",
    runId: "r1",
    createdAt: 0,
    source: "opencode",
    delivery: "live",
    allowReason: true,
    allowCustom: true,
    questions: [
      {
        id: "scope",
        question: "Which scope?",
        allowCustom: true,
        options: [
          { id: "narrow", label: "Narrow" },
          { id: "wide", label: "Wide" },
        ],
      },
    ],
    ...over,
  };
}

function askClient(req: unknown, answerImpl?: (id: string, body: unknown) => Promise<unknown>) {
  const calls: Array<{ id: string; body: unknown }> = [];
  currentClient = {
    listTasks: async () => [{ id: "t1", title: "T" }],
    pendingInteractions: async () => [req],
    answerAskQuestions: async (id: string, body: unknown) => {
      calls.push({ id, body });
      return answerImpl ? answerImpl(id, body) : { ok: true };
    },
  } as unknown as AgetorClient;
  return calls;
}

test("opencode question: an option is posted by id, labels alongside", async () => {
  outputs.length = 0;
  const calls = askClient(ocAskReq());
  selectImpl = pickLabel("Wide");
  textImpl = async () => ""; // the note prompt, left empty: no note is sent
  await cmdAnswer(["t1"], flags);
  expect(calls).toEqual([{ id: "oq1", body: [{ selected: ["Wide"], selectedOptionIds: ["wide"] }] }]);
});

test("opencode question: where allowCustom, Other takes typed text (and only that)", async () => {
  outputs.length = 0;
  const calls = askClient(ocAskReq());
  let labels: string[] = [];
  selectImpl = async (opts) => {
    labels = opts.options.map((o) => o.label);
    return opts.options.find((o) => o.label.startsWith("✎ Other"))!.value;
  };
  textImpl = async () => "  somewhere in between ";
  await cmdAnswer(["t1"], flags);
  expect(labels).toEqual(["Narrow", "Wide", "✎ Other — type a custom answer", "Skip"]);
  expect(calls).toEqual([{ id: "oq1", body: [{ selected: [], custom: "somewhere in between" }] }]);
});

test("opencode question: no Other row where the question takes no typed text", async () => {
  const base = ocAskReq();
  const req = ocAskReq({ allowCustom: false, questions: [{ ...base.questions[0]!, allowCustom: false }] });
  const calls = askClient(req);
  let labels: string[] = [];
  selectImpl = async (opts) => {
    labels = opts.options.map((o) => o.label);
    return opts.options[0]!.value;
  };
  textImpl = async () => {
    throw new Error("a question that takes no text must not ask for a note");
  };
  await cmdAnswer(["t1"], flags);
  expect(labels).toEqual(["Narrow", "Wide", "Skip"]);
  expect(calls[0]!.body).toEqual([{ selected: ["Narrow"], selectedOptionIds: ["narrow"] }]);
});

test("opencode question: --skip posts { skip: true } with no prompt, and --reason rides along", async () => {
  const calls = askClient(ocAskReq());
  selectImpl = async () => {
    throw new Error("must not prompt");
  };
  await cmdAnswer(["t1", "--skip"], flags);
  await cmdAnswer(["t1", "--skip", "--reason", "not relevant"], flags);
  expect(calls).toEqual([
    { id: "oq1", body: { skip: true } },
    { id: "oq1", body: { skip: true, message: "not relevant" } },
  ]);
});

test("opencode question: an empty --reason is omitted from the skip", async () => {
  const calls = askClient(ocAskReq());
  await cmdAnswer(["t1", "--skip", "--reason", "   "], flags);
  expect(calls).toEqual([{ id: "oq1", body: { skip: true } }]);
});

test("opencode question: the Skip row asks for a reason, and an empty one skips without words", async () => {
  const calls = askClient(ocAskReq());
  selectImpl = pickLabel("Skip");
  textImpl = async () => "I will decide later";
  await cmdAnswer(["t1"], flags);
  textImpl = async () => "";
  await cmdAnswer(["t1"], flags);
  expect(calls).toEqual([
    { id: "oq1", body: { skip: true, message: "I will decide later" } },
    { id: "oq1", body: { skip: true } },
  ]);
});

test("opencode question: --reason without --skip is refused; --skip on a claude question is refused", async () => {
  const calls = askClient(ocAskReq());
  await expect(cmdAnswer(["t1", "--reason", "x"], flags)).rejects.toThrow("needs --skip");
  expect(calls).toEqual([]);
  const claudeCalls = askClient({ ...ocAskReq(), source: undefined });
  await expect(cmdAnswer(["t1", "--skip"], flags)).rejects.toThrow("only skips an OpenCode or Antigravity question");
  expect(claudeCalls).toEqual([]);
});

test("opencode question: a refused skip (400) is printed and leaves the card pending", async () => {
  outputs.length = 0;
  askClient(ocAskReq(), async () => {
    throw new ApiError(400, { error: "message is too long (max 4096 characters)" }, "message is too long (max 4096 characters)");
  });
  await cmdAnswer(["t1", "--skip", "--reason", "x"], flags);
  expect(outputs.some((l) => l.includes("too long"))).toBe(true);
  expect(outputs.some((l) => l.includes("skipped"))).toBe(false);
});

test("opencode question: text from the card prints escaped", async () => {
  outputs.length = 0;
  const base = ocAskReq();
  askClient(ocAskReq({ title: "Pick\u001b[2J", questions: [{ ...base.questions[0]!, question: "Q\u001b[31m?" }] }));
  selectImpl = async () => CANCEL;
  await cmdAnswer(["t1"], flags);
  expect(outputs.join("\n")).not.toContain("\u001b");
});

test("opencode permission: --reason with two permission cards pending answers neither", async () => {
  const calls: Array<{ id: string; body: unknown }> = [];
  currentClient = {
    listTasks: async () => [{ id: "t1", title: "T" }],
    pendingInteractions: async () => [ocPermReq({ id: "oc1" }), ocPermReq({ id: "oc2" })],
    answerFxPermission: async (id: string, body: unknown) => {
      calls.push({ id, body });
      return { ok: true };
    },
  } as unknown as AgetorClient;
  selectImpl = async () => {
    throw new Error("must not prompt");
  };
  await expect(cmdAnswer(["t1", "--reason", "no"], flags)).rejects.toThrow("several are pending");
  expect(calls).toEqual([]);
});

// ── Antigravity elicitation cards: the same form, with no reason ───────────

/** The two-question shape agy 1.5.22 asks: a multi-select, then one choice. */
function agyAskReq(over: Record<string, unknown> = {}) {
  const options = [{ id: "1", label: "Red" }, { id: "2", label: "Blue" }];
  return {
    kind: "ask_questions", id: "agy1", taskId: "t1", runId: "r1", createdAt: 0,
    source: "antigravity", delivery: "live", allowReason: false, allowCustom: true,
    title: "The agent has 2 questions.",
    questions: [
      { id: "q1", question: "Which colors?", multiSelect: true, allowCustom: true, options },
      { id: "q2", question: "Which one?", multiSelect: false, allowCustom: true, options },
    ],
    ...over,
  };
}

test("antigravity question: options are posted by id, a multi-select with its typed text", async () => {
  outputs.length = 0;
  const calls = askClient(agyAskReq());
  multiselectImpl = async (opts) => [opts.options[0]!.value, opts.options.find((o) => o.label.startsWith("✎ Other"))!.value];
  // "Your answer" is the Other row's box; the single choice's "Note (optional)" is left empty.
  textImpl = async (opts) => (opts.message === "Your answer" ? "teal" : "");
  selectImpl = pickLabel("Blue");
  await cmdAnswer(["t1"], flags);
  expect(calls).toEqual([{
    id: "agy1",
    body: [{ selected: ["Red"], selectedOptionIds: ["1"], custom: "teal" }, { selected: ["Blue"], selectedOptionIds: ["2"] }],
  }]);
  expect(outputs).toContain("✓ answered");
});

test("antigravity question: the Skip row and --skip post { skip: true } and never ask for a reason", async () => {
  const calls = askClient(agyAskReq());
  textImpl = async () => {
    throw new Error("must not ask for a reason");
  };
  multiselectImpl = async (opts) => [opts.options.find((o) => o.label === "Skip")!.value];
  await cmdAnswer(["t1"], flags);
  await cmdAnswer(["t1", "--skip"], flags);
  expect(calls).toEqual([{ id: "agy1", body: { skip: true } }, { id: "agy1", body: { skip: true } }]);
});

test("antigravity question: --reason is refused before anything is sent", async () => {
  const calls = askClient(agyAskReq());
  await expect(cmdAnswer(["t1", "--skip", "--reason", "x"], flags)).rejects.toThrow("takes no reason");
  expect(calls).toEqual([]);
});

test("antigravity question: title, question and option text print escaped", async () => {
  outputs.length = 0;
  notes.length = 0;
  const base = agyAskReq();
  askClient(agyAskReq({
    title: "Pick\u001b[2J",
    questions: [{ ...base.questions[1]!, question: "Q\u001b[31m?", options: [{ id: "1", label: "Red\u001b[0m" }] }],
  }));
  let labels: string[] = [];
  selectImpl = async (opts) => {
    labels = opts.options.map((o) => o.label);
    return CANCEL;
  };
  await cmdAnswer(["t1"], flags);
  expect(labels[0]).toContain("Red");
  expect(notes).toHaveLength(1);
  expect([...outputs, ...notes, ...labels].join("\n")).not.toContain("\u001b");
});

// ── tmux cards: Enter-only and the OAuth code box (T12) ────────────────────

function tmuxReq(overrides: Record<string, unknown> = {}): unknown {
  return {
    kind: "tmux_prompt", id: "tp1", taskId: "t1", runId: "r1", createdAt: 0,
    paneText: "Login successful. Press Enter to continue…", choices: [], fingerprint: "fp",
    ...overrides,
  };
}

function makeTmuxClient(
  req: unknown,
  respond: (id: string, body: unknown) => { ok: boolean; error?: string } = () => ({ ok: true }),
): { client: AgetorClient; calls: Array<{ id: string; body: unknown }> } {
  const calls: Array<{ id: string; body: unknown }> = [];
  const client = {
    listTasks: async () => [{ id: "t1", title: "T" }],
    pendingInteractions: async () => [req],
    answerTmuxPrompt: async (id: string, body: unknown) => {
      calls.push({ id, body });
      return respond(id, body);
    },
  } as unknown as AgetorClient;
  return { client, calls };
}

test("tmux enter card: the rows are Continue (press Enter) and Reject / Esc, and Continue posts { enter: true }", async () => {
  outputs.length = 0;
  const { client, calls } = makeTmuxClient(tmuxReq({ answerKind: "enter" }));
  currentClient = client;
  let labels: string[] = [];
  selectImpl = async (opts) => {
    labels = opts.options.map((o) => o.label);
    return opts.options.find((o) => o.label === "Continue (press Enter)")!.value;
  };
  await cmdAnswer(["t1"], flags);
  expect(labels).toEqual(["Continue (press Enter)", "Reject / Esc"]);
  expect(calls).toEqual([{ id: "tp1", body: { enter: true } }]);
  expect(outputs.some((l) => l.includes("answered"))).toBe(true);
});

test("tmux enter card: Reject / Esc posts { reject: true }", async () => {
  outputs.length = 0;
  const { client, calls } = makeTmuxClient(tmuxReq({ answerKind: "enter" }));
  currentClient = client;
  selectImpl = pickLabel("Reject / Esc");
  await cmdAnswer(["t1"], flags);
  expect(calls).toEqual([{ id: "tp1", body: { reject: true } }]);
});

test("tmux choice card is unchanged: a choice posts { key }, Reject posts { reject: true }", async () => {
  outputs.length = 0;
  const req = tmuxReq({ choices: [{ key: "1", label: "No, exit" }, { key: "2", label: "Yes, add it" }], paneText: "Adding a new directory" });
  const { client, calls } = makeTmuxClient(req);
  currentClient = client;
  selectImpl = pickLabel("Yes, add it");
  await cmdAnswer(["t1"], flags);
  expect(calls).toEqual([{ id: "tp1", body: { key: "2" } }]);
});

test("tmux code card: a masked password prompt, validated locally, posts { code } and never prints it", async () => {
  outputs.length = 0;
  const { client, calls } = makeTmuxClient(tmuxReq({ answerKind: "code", paneText: "Paste code here if prompted > ••••" }));
  currentClient = client;
  let validate: ((v: string) => string | undefined) | undefined;
  passwordImpl = async (opts) => {
    validate = opts.validate;
    return "  test-code-123  ";
  };
  selectImpl = async () => {
    throw new Error("a code card has no pick list");
  };
  await cmdAnswer(["t1"], flags);
  expect(calls).toEqual([{ id: "tp1", body: { code: "test-code-123" } }]);
  expect(outputs.join("\n")).not.toContain("test-code-123");
  // The local validation uses the shared rules and never quotes the input.
  expect(validate!("")).toBe("Paste the code first.");
  expect(validate!("a\nb")).toBe("The code must be a single line.");
  expect(validate!("x".repeat(513))).toBe("The code is longer than 512 characters.");
  expect(validate!("ok-code")).toBeUndefined();
});

test("tmux code card: cancelling the prompt posts nothing", async () => {
  outputs.length = 0;
  cancelCalls.length = 0;
  const { client, calls } = makeTmuxClient(tmuxReq({ answerKind: "code" }));
  currentClient = client;
  passwordImpl = async () => CANCEL;
  await cmdAnswer(["t1"], flags);
  expect(calls).toEqual([]);
  expect(cancelCalls.length).toBeGreaterThan(0);
});

test("tmux card: a refusal exits nonzero and stops before the next card; an in-flight 409 says so", async () => {
  outputs.length = 0;
  const savedExit = process.exitCode;
  let posts = 0;
  currentClient = {
    listTasks: async () => [{ id: "t1", title: "T" }],
    pendingInteractions: async () => [tmuxReq({ id: "p1", answerKind: "enter" }), tmuxReq({ id: "p2", answerKind: "enter" })],
    answerTmuxPrompt: async () => {
      posts++;
      throw new ApiError(
        409,
        { ok: false, error: "this prompt is already being answered", code: "answer-in-flight" },
        "this prompt is already being answered",
      );
    },
  } as unknown as AgetorClient;
  selectImpl = pickLabel("Continue (press Enter)");
  try {
    await cmdAnswer(["t1"], flags);
    expect(posts).toBe(1); // the second card is never answered after a refusal
    expect(process.exitCode).toBe(1);
    expect(outputs.some((l) => l.includes("already being answered elsewhere"))).toBe(true);
    expect(outputs.some((l) => l.includes("the prompt changed"))).toBe(false);
  } finally {
    process.exitCode = savedExit ?? 0;
  }
});

test("tmux card: a 409 says the prompt changed and a 400 on a code never echoes it", async () => {
  outputs.length = 0;
  const savedExit = process.exitCode;
  const req = tmuxReq({ answerKind: "enter" });
  currentClient = {
    listTasks: async () => [{ id: "t1", title: "T" }],
    pendingInteractions: async () => [req],
    answerTmuxPrompt: async () => {
      throw new ApiError(409, { error: "the prompt changed on screen — the card will refresh" }, "the prompt changed on screen — the card will refresh");
    },
  } as unknown as AgetorClient;
  selectImpl = pickLabel("Continue (press Enter)");
  await cmdAnswer(["t1"], flags);
  expect(outputs.some((l) => l.includes("the prompt changed — run `agetor answer` again"))).toBe(true);

  outputs.length = 0;
  const codeReq = tmuxReq({ answerKind: "code" });
  currentClient = {
    listTasks: async () => [{ id: "t1", title: "T" }],
    pendingInteractions: async () => [codeReq],
    answerTmuxPrompt: async () => {
      throw new ApiError(400, { error: "the code must be a single line" }, "the code must be a single line");
    },
  } as unknown as AgetorClient;
  passwordImpl = async () => "secret-value";
  await cmdAnswer(["t1"], flags);
  expect(outputs.some((l) => l.includes("the code must be a single line"))).toBe(true);
  expect(outputs.join("\n")).not.toContain("secret-value");
  expect(process.exitCode).toBe(1);
  process.exitCode = savedExit ?? 0;
});

test("tmux card: pane text is printed through the terminal-text escaper and a held card says so", async () => {
  outputs.length = 0;
  const { client } = makeTmuxClient(tmuxReq({ answerKind: "enter", held: true, paneText: "evil \u001b[2J pane \u0007" }));
  currentClient = client;
  selectImpl = pickLabel("Continue (press Enter)");
  await cmdAnswer(["t1"], flags);
  const joined = outputs.join("\n");
  expect(joined).not.toContain("\u001b");
  expect(joined).not.toContain("\u0007");
  expect(joined).toContain("Claude didn't take the first keypress");
});

// ── Notes next to a single-choice pick (docs/plans/claude-answer-notes.md T6) ──

/** A Claude (scraper) or Cursor question card. */
function plainAskReq(over: Record<string, unknown> = {}) {
  return {
    kind: "ask_questions", id: "ca1", taskId: "t1", runId: "r1", createdAt: 0,
    source: "scraper",
    questions: [{ question: "Which shade?", options: [{ label: "Red" }, { label: "Blue" }] }],
    ...over,
  };
}

const noteMessages: string[] = [];
const noteText = (reply: string | symbol): TextImpl => async (opts) => {
  noteMessages.push(opts.message);
  return reply;
};

test("claude question: a single pick then a note posts the option and the text together", async () => {
  outputs.length = 0;
  noteMessages.length = 0;
  const calls = askClient(plainAskReq());
  selectImpl = pickLabel("Red");
  textImpl = noteText("  use a darker shade  ");
  await cmdAnswer(["t1"], flags);
  expect(noteMessages).toEqual(["Note (optional)"]);
  expect(calls).toEqual([{ id: "ca1", body: [{ selected: ["Red"], custom: "use a darker shade" }] }]);
  // The core joins them; the CLI never writes the joined text itself.
  expect(JSON.stringify(calls)).not.toContain("Notes:");
  expect(outputs).toContain("✓ answered");
});

test("claude question: an empty note sends the option alone", async () => {
  const calls = askClient(plainAskReq());
  selectImpl = pickLabel("Blue");
  textImpl = noteText("");
  await cmdAnswer(["t1"], flags);
  expect(calls).toEqual([{ id: "ca1", body: [{ selected: ["Blue"] }] }]);
});

test("claude question: cancelling the note prompt answers nothing", async () => {
  cancelCalls.length = 0;
  const calls = askClient(plainAskReq());
  selectImpl = pickLabel("Red");
  textImpl = noteText(CANCEL);
  await cmdAnswer(["t1"], flags);
  expect(calls).toEqual([]);
  expect(cancelCalls).toEqual(["cancelled"]);
});

test("claude question: Other asks for the answer itself, not a note; a multi-select asks for no note", async () => {
  noteMessages.length = 0;
  const calls = askClient(plainAskReq());
  selectImpl = async (opts) => opts.options.find((o) => o.label.startsWith("✎ Other"))!.value;
  textImpl = noteText("my own");
  await cmdAnswer(["t1"], flags);
  expect(noteMessages).toEqual(["Your answer"]);
  expect(calls).toEqual([{ id: "ca1", body: [{ selected: [], custom: "my own" }] }]);

  noteMessages.length = 0;
  const multiCalls = askClient(plainAskReq({
    questions: [{ question: "Toppings?", multiSelect: true, options: [{ label: "Ham" }, { label: "Cheese" }] }],
  }));
  multiselectImpl = async (opts) => [opts.options[0]!.value, opts.options[1]!.value];
  textImpl = noteText("unused");
  await cmdAnswer(["t1"], flags);
  expect(noteMessages).toEqual([]);
  expect(multiCalls).toEqual([{ id: "ca1", body: [{ selected: ["Ham", "Cheese"] }] }]);
});

test("claude question: each question of a card gets its own optional note", async () => {
  noteMessages.length = 0;
  const calls = askClient(plainAskReq({
    questions: [
      { question: "Shade?", options: [{ label: "Red" }] },
      { question: "Size?", options: [{ label: "Large" }] },
    ],
  }));
  selectImpl = async (opts) => opts.options[0]!.value;
  const replies = ["darker", ""];
  textImpl = async (opts) => {
    noteMessages.push(opts.message);
    return replies.shift()!;
  };
  await cmdAnswer(["t1"], flags);
  expect(noteMessages).toEqual(["Note (optional)", "Note (optional)"]);
  expect(calls[0]!.body).toEqual([{ selected: ["Red"], custom: "darker" }, { selected: ["Large"] }]);
});

test("cursor question: a note and a custom answer are no longer refused", async () => {
  outputs.length = 0;
  const cursorReq = (over: Record<string, unknown> = {}) => plainAskReq({
    source: "cursor",
    questions: [{ id: "q1", question: "Which?", options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }] }],
    ...over,
  });
  const noted = askClient(cursorReq());
  selectImpl = pickLabel("Beta");
  textImpl = noteText("because");
  await cmdAnswer(["t1"], flags);
  expect(noted).toEqual([{ id: "ca1", body: [{ selected: ["Beta"], selectedOptionIds: ["b"], custom: "because" }] }]);

  const custom = askClient(cursorReq());
  selectImpl = async (opts) => opts.options.find((o) => o.label.startsWith("✎ Other"))!.value;
  textImpl = noteText("something else");
  await cmdAnswer(["t1"], flags);
  expect(custom).toEqual([{ id: "ca1", body: [{ selected: [], custom: "something else" }] }]);
  expect(outputs.join("\n")).not.toContain("cannot accept");
});

test("opencode question: a single pick takes a note where the question takes text", async () => {
  noteMessages.length = 0;
  const calls = askClient(ocAskReq());
  selectImpl = pickLabel("Narrow");
  textImpl = noteText("only the api");
  await cmdAnswer(["t1"], flags);
  expect(noteMessages).toEqual(["Note (optional)"]);
  expect(calls).toEqual([{ id: "oq1", body: [{ selected: ["Narrow"], selectedOptionIds: ["narrow"], custom: "only the api" }] }]);
});

test("antigravity question: a single pick takes a note; cancelling it posts nothing", async () => {
  const calls = askClient(agyAskReq({
    questions: [{ id: "q2", question: "Which one?", multiSelect: false, allowCustom: true, options: [{ id: "1", label: "Red" }] }],
  }));
  selectImpl = pickLabel("Red");
  textImpl = noteText("teal-ish");
  await cmdAnswer(["t1"], flags);
  expect(calls).toEqual([{ id: "agy1", body: [{ selected: ["Red"], selectedOptionIds: ["1"], custom: "teal-ish" }] }]);

  calls.length = 0;
  textImpl = noteText(CANCEL);
  await cmdAnswer(["t1"], flags);
  expect(calls).toEqual([]);
});

test("a failed answer prints the server's reason escaped, not a bare 'failed to answer'", async () => {
  outputs.length = 0;
  askClient(plainAskReq(), async () => ({
    ok: false,
    withheld: true,
    savedToBacklog: true,
    delivery: "drive",
    reason: "notes field \u001b[31mcouldn't be confirmed, so nothing was sent",
  }));
  selectImpl = pickLabel("Red");
  textImpl = noteText("darker");
  await cmdAnswer(["t1"], flags);
  const printed = outputs.join("\n");
  expect(printed).toContain("couldn't be confirmed, so nothing was sent");
  expect(printed).not.toContain("\u001b");
  expect(printed).not.toContain("failed to answer");
});

test("a failed answer with no reason still says it failed", async () => {
  outputs.length = 0;
  askClient(plainAskReq(), async () => ({ ok: false }));
  selectImpl = pickLabel("Red");
  textImpl = noteText("");
  await cmdAnswer(["t1"], flags);
  expect(outputs).toContain("failed to answer");
});

test("a refused answer (400) on a claude question is printed escaped and leaves the card pending", async () => {
  outputs.length = 0;
  askClient(plainAskReq(), async () => {
    throw new ApiError(400, { error: "bad \u001b[2J answer" }, "bad \u001b[2J answer");
  });
  selectImpl = pickLabel("Red");
  textImpl = noteText("");
  await cmdAnswer(["t1"], flags);
  const printed = outputs.join("\n");
  expect(printed).toContain("bad");
  expect(printed).not.toContain("\u001b");
  expect(printed).not.toContain("answered");
});

test("claude question: option labels print escaped in the picker", async () => {
  askClient(plainAskReq({ questions: [{ question: "Q?", options: [{ label: "Red\u001b[0m", description: "d\u001b[2J" }] }] }));
  let rows: SelectOption[] = [];
  selectImpl = async (opts) => {
    rows = opts.options;
    return CANCEL;
  };
  await cmdAnswer(["t1"], flags);
  expect(rows.length).toBeGreaterThan(0);
  // The visible label shows the escape as text; the raw value (the pick key) is never printed.
  expect(rows[0]!.label).toContain("\\u001b");
  expect(rows.map((r) => r.label).join("")).not.toContain("\u001b");
  expect(rows.map((r) => (r as { hint?: string }).hint ?? "").join("")).not.toContain("\u001b");
});
