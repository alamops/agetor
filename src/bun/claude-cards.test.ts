// The cards of a Claude agent host (claude-cards.ts): pure builders, so no data folder is touched.
// HOME and the data folders are pinned anyway, before anything is imported, as every test of this repo does.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestRoot, snapshotTestEnv } from "./test-data-dir.ts";

const ROOT = mkdtempSync(path.join(tmpdir(), "ccards-"));
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
afterAll(() => {
  restoreEnv();
  // not a plain rmSync: the data folder is kept when db-path.ts is pinned to it
  rmTestRoot(ROOT, path.join(ROOT, "data"));
});

const cards = await import("./claude-cards.ts");
const { CLAUDE_REJECT_MESSAGE } = await import("./claude-sdk-options.ts");

describe("permission cards", () => {
  test("Yes and No; 'don't ask again' only when Claude offered a rule to remember", () => {
    const plain = cards.buildPermissionCard({ toolName: "Bash", input: { command: "ls" } });
    expect(plain.choices.map((c) => c.label)).toEqual(["Yes", "No"]);
    const withRule = cards.buildPermissionCard({ toolName: "Bash", displayName: "Bash", input: { command: "ls" }, suggestions: [{ type: "addRules" }] });
    expect(withRule.choices.map((c) => c.label)).toEqual(["Yes", "Yes, and don't ask again for Bash", "No"]);
    expect(withRule.keys["2"]).toEqual({ decision: "allow", always: true });
  });

  test("No is Claude Code's own rejection sentence and ends the turn", () => {
    const card = cards.buildPermissionCard({ toolName: "Bash" });
    expect(card.keys["2"]).toEqual({ decision: "deny", message: CLAUDE_REJECT_MESSAGE, interrupt: true });
  });

  test("the card text names the command", () => {
    expect(cards.buildPermissionCard({ toolName: "Bash", input: { command: "rm -rf build" } }).paneText).toContain("rm -rf build");
  });
});

describe("plan cards", () => {
  test("three rows, in order; approval picks the mode and the third row refuses the plan", () => {
    const card = cards.buildPlanCard({ input: { plan: "1. do it" } });
    expect(card.choices.map((c) => c.label)).toEqual(["Yes, and use auto mode", "Yes, manually approve edits", "Tell Claude what to change"]);
    expect(card.keys["1"]).toEqual({ decision: "approve", mode: "auto" });
    expect(card.keys["2"]).toEqual({ decision: "approve", mode: "default" });
    expect(card.keys["3"]).toEqual({ decision: "deny", message: CLAUDE_REJECT_MESSAGE, interrupt: true });
    expect(card.paneText).toContain("1. do it");
  });
});

describe("question cards", () => {
  const payload = { input: { questions: [{ question: "Which colour?", header: "Colour", multiSelect: false, options: [{ label: "Red", description: "warm" }, { label: "Blue" }] }] } };

  test("the questions are the card's", () => {
    const qs = cards.buildQuestions(payload);
    expect(qs).toHaveLength(1);
    expect(qs[0]!.options.map((o) => o.label)).toEqual(["Red", "Blue"]);
    expect(qs[0]!.header).toBe("Colour");
  });

  test("an option with a note: the note rides as the answer's note (F7) and nothing is added to anyone's words", () => {
    const res = cards.questionAnswer(["Which colour?"], { answers: [{ selected: ["Red"], custom: "a darker shade" }] });
    expect(res).toEqual({ ok: true, answer: { answers: { "Which colour?": "Red" }, annotations: { "Which colour?": { notes: "a darker shade" } } } });
  });

  test("a typed answer alone is the answer; no answer is an error; Skip is the refusal", () => {
    expect(cards.questionAnswer(["Q"], { answers: [{ selected: [], custom: "mauve" }] })).toEqual({ ok: true, answer: { answers: { Q: "mauve" } } });
    expect(cards.questionAnswer(["Q"], { answers: [{ selected: [] }] }).ok).toBe(false);
    expect(cards.questionAnswer(["Q"], {}).ok).toBe(false);
    expect(cards.questionAnswer(["Q"], { skip: true })).toEqual({ ok: true, answer: { decision: "deny", message: CLAUDE_REJECT_MESSAGE, interrupt: true } });
  });
});

describe("link and form cards", () => {
  test("a link card carries the link and two rows", () => {
    const card = cards.buildLinkCard({ serverName: "github", url: "https://example.test/login" });
    expect(card.paneText).toContain("https://example.test/login");
    expect(card.choices.map((c) => c.label)).toEqual(["I opened the link", "Decline"]);
    expect(card.keys["1"]).toEqual({ action: "accept" });
    expect(card.keys["2"]).toEqual({ action: "decline" });
  });

  test("a form is one question per field, typed back into the form's content", () => {
    const payload = {
      serverName: "db",
      requestedSchema: { properties: { name: { type: "string", title: "Name" }, size: { type: "integer" }, ok: { type: "boolean" }, tier: { type: "string", enum: ["a", "b"], enumNames: ["Alpha", "Beta"] } } },
    };
    const card = cards.buildFormCard(payload);
    expect(card.fields).toEqual(["name", "size", "ok", "tier"]);
    expect(card.questions[3]!.options.map((o) => o.label)).toEqual(["Alpha", "Beta"]);
    const res = cards.formAnswer(card, payload, { answers: [{ selected: [], custom: "x" }, { selected: [], custom: "3.7" }, { selected: ["Yes"] }, { selected: ["Beta"] }] });
    expect(res).toEqual({ ok: true, answer: { action: "accept", content: { name: "x", size: 3, ok: true, tier: "b" } } });
    expect(cards.formAnswer(card, payload, { answers: [{ selected: [], custom: "x" }, { selected: [], custom: "many" }, { selected: ["Yes"] }, { selected: ["Beta"] }] }).ok).toBe(false);
    expect(cards.formAnswer(card, payload, { skip: true })).toEqual({ ok: true, answer: { action: "decline" } });
  });
});

describe("a form's titled choices", () => {
  const payload = {
    requestedSchema: {
      properties: {
        plan: { type: "string", title: "Plan", oneOf: [{ const: "p1", title: "Free" }, { const: "p2", title: "Team" }] },
        areas: { type: "array", title: "Areas", items: { anyOf: [{ const: 1, title: "Sales" }, { const: 2, title: "Support" }] } },
        region: { type: "string", oneOf: [{ const: "eu", title: "Main" }, { const: "us", title: "Main" }] },
      },
    },
  };

  test("are options, not typed text, and the answer carries the constant", () => {
    const card = cards.buildFormCard(payload);
    expect(card.questions.map((q) => [q.options.map((o) => o.label), q.multiSelect, q.allowCustom])).toEqual([
      [["Free", "Team"], false, false], [["Sales", "Support"], true, false], [["Main (eu)", "Main (us)"], false, false],
    ]);
    const res = cards.formAnswer(card, payload, { answers: [{ selected: ["Team"] }, { selected: ["Sales", "Support"] }, { selected: ["Main (us)"] }] });
    expect(res).toEqual({ ok: true, answer: { action: "accept", content: { plan: "p2", areas: [1, 2], region: "us" } } });
  });
});

describe("a form's required fields and list fields (review)", () => {
  const payload = {
    serverName: "db",
    requestedSchema: {
      required: ["name", "tags"],
      properties: {
        name: { type: "string", title: "Name" },
        note: { type: "string" },
        tags: { type: "array", title: "Tags", items: { type: "string", enum: ["a", "b", "c"], enumNames: ["Alpha", "Beta", "Gamma"] } },
      },
    },
  };

  test("an empty required field is never sent: the answer is refused so the card stays open; an optional one is left out", () => {
    const card = cards.buildFormCard(payload);
    const empty = cards.formAnswer(card, payload, { answers: [{ selected: [], custom: "  " }, { selected: [], custom: "" }, { selected: ["Alpha"] }] });
    expect(empty.ok).toBe(false);
    expect(empty.ok === false ? empty.error : "").toContain("Name");
    const ok = cards.formAnswer(card, payload, { answers: [{ selected: [], custom: "x" }, { selected: [], custom: "" }, { selected: ["Alpha"] }] });
    expect(ok).toEqual({ ok: true, answer: { action: "accept", content: { name: "x", tags: ["a"] } } }); // `note` is optional: out
    const noTags = cards.formAnswer(card, payload, { answers: [{ selected: [], custom: "x" }, { selected: [], custom: "" }, { selected: [] }] });
    expect(noTags.ok).toBe(false); // a required list with no pick
  });

  test("a list field is a multi-select and keeps its type: a list of the items' values", () => {
    const card = cards.buildFormCard(payload);
    expect(card.questions[2]!.multiSelect).toBe(true);
    expect(card.questions[2]!.options.map((o) => o.label)).toEqual(["Alpha", "Beta", "Gamma"]);
    const res = cards.formAnswer(card, payload, { answers: [{ selected: [], custom: "x" }, { selected: [], custom: "" }, { selected: ["Alpha", "Gamma"] }] });
    expect(res).toEqual({ ok: true, answer: { action: "accept", content: { name: "x", tags: ["a", "c"] } } });
  });
});

describe("card ids", () => {
  test("the same on every restart, and different per host, request and run", () => {
    expect(cards.hostCardId("h1", "r1")).toBe(cards.hostCardId("h1", "r1"));
    expect(cards.hostCardId("h1", "r1")).not.toBe(cards.hostCardId("h2", "r1"));
    expect(cards.hostCardId("h1", "r1")).not.toBe(cards.hostCardId("h1", "r2"));
    expect(cards.trustCardId("run-1")).toBe(cards.trustCardId("run-1"));
    expect(cards.trustCardId("run-1")).not.toBe(cards.trustCardId("run-2"));
    expect(cards.hostCardId("h1", "r1")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });
});
