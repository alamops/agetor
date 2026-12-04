// RunPanel's Antigravity surfaces: the context chip's sentinel scan, the
// elicitation question card, the subagent tab and its log. Rendered to
// static markup, like SwitchAccountControl.test.tsx, since there is no DOM
// harness; the click-through lives in e2e.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { fxUsageChipText } from "@/lib/fx-usage";
import type { PendingInteraction } from "@/lib/api";
import { FX_PROVIDER_STATUS_PREFIX, FX_USAGE_STATUS_PREFIX, type RunEvent, type Subagent } from "../../../shared/types.ts";
import {
  AskQuestionsCard,
  SubagentTab,
  TranscriptContent,
  askCardAnswerBody,
  runStatusSentinels,
} from "./RunPanel.tsx";

const status = (data: string, runId = "r1"): RunEvent => ({ runId, taskId: "t1", stream: "status", data, ts: 1 });
const usage = (body: object, runId = "r1") => status(`${FX_USAGE_STATUS_PREFIX}${JSON.stringify(body)}`, runId);

describe("runStatusSentinels for antigravity", () => {
  test("a usage row becomes the run's context chip", () => {
    const { usageByRunId } = runStatusSentinels([usage({ used: 14_000, size: 1_000_000 })], "antigravity");
    expect(fxUsageChipText(usageByRunId.get("r1")!)).toBe("14k/1M");
  });

  test("the `used: 0` sent right after session/new draws no chip, and a real reading still does", () => {
    const zero = usage({ used: 0, size: 1_000_000 });
    expect(runStatusSentinels([zero], "antigravity").usageByRunId.size).toBe(0);
    const { usageByRunId } = runStatusSentinels([zero, usage({ used: 10, size: 1000 })], "antigravity");
    expect(usageByRunId.get("r1")).toEqual({ used: 10, size: 1000 });
  });

  test("the zero rule is antigravity's alone", () => {
    expect(runStatusSentinels([usage({ used: 0, size: 1000 })], "fx").usageByRunId.size).toBe(1);
  });

  test("fx's other sentinels are not read for antigravity", () => {
    const events = [status(`${FX_PROVIDER_STATUS_PREFIX}gateway`)];
    expect(runStatusSentinels(events, "fx").providerByRunId.get("r1")).toBe("gateway");
    expect(runStatusSentinels(events, "antigravity").providerByRunId.size).toBe(0);
  });

  test("a kind that feeds no sentinel is not scanned", () => {
    expect(runStatusSentinels([usage({ used: 10, size: 1000 })], "gemini").usageByRunId.size).toBe(0);
  });
});

type Ask = Extract<PendingInteraction, { kind: "ask_questions" }>;

const ask = (over: Partial<Ask> = {}): Ask => ({
  kind: "ask_questions",
  id: "ask-1",
  taskId: "t1",
  runId: "r1",
  createdAt: 1,
  source: "antigravity",
  title: "The agent has 2 questions.",
  allowCustom: true,
  allowReason: false,
  questions: [
    {
      id: "q1",
      question: "Which color should I use?",
      multiSelect: false,
      allowCustom: true,
      options: [{ id: "1", label: "Red" }, { id: "2", label: "Blue" }],
    },
    {
      id: "q2",
      question: "Which sizes?",
      multiSelect: true,
      allowCustom: false,
      options: [{ id: "1", label: "Small" }, { id: "2", label: "Large" }],
    },
  ],
  ...over,
});

const card = (req: Ask) => renderToStaticMarkup(<AskQuestionsCard req={req} onResolved={() => {}} />);

describe("AskQuestionsCard for antigravity", () => {
  test("renders each field under Antigravity's name, with typed text only where the field takes it", () => {
    const markup = card(ask());
    expect(markup).toContain("Antigravity is asking");
    expect(markup).toContain("The agent has 2 questions.");
    expect(markup).toContain("Which color should I use?");
    expect(markup).toContain("Which sizes?");
    expect(markup.match(/type="radio"/g)).toHaveLength(2);
    expect(markup.match(/type="checkbox"/g)).toHaveLength(2);
    expect(markup).toContain('data-testid="ask-questions-custom-0"');
    expect(markup).not.toContain('data-testid="ask-questions-custom-1"');
    expect(markup).toContain('data-testid="ask-questions-skip"');
  });

  test("offers no skip reason, which the route refuses for this source", () => {
    expect(card(ask({ allowReason: true }))).not.toContain('data-testid="ask-questions-skip-reason"');
    // Positive control: the same card from OpenCode does offer one.
    expect(card(ask({ source: "opencode", allowReason: true }))).toContain('data-testid="ask-questions-skip-reason"');
  });

  test("posts option ids and typed text, never labels", () => {
    expect(askCardAnswerBody(ask(), [{ selected: ["2"], custom: "" }, { selected: ["1", "2"], custom: "" }])).toEqual({
      answers: [{ selected: [], selectedOptionIds: ["2"] }, { selected: [], selectedOptionIds: ["1", "2"] }],
    });
    // Typed text replaces a single-select pick; a field that takes none drops it.
    expect(askCardAnswerBody(ask(), [{ selected: ["2"], custom: " Green " }, { selected: ["1"], custom: "x" }])).toEqual({
      answers: [{ selected: [], custom: "Green" }, { selected: [], selectedOptionIds: ["1"] }],
    });
  });

  test("a claude card keeps its own body", () => {
    expect(askCardAnswerBody(ask({ source: "scraper" }), [{ selected: ["Red"], custom: "" }])).toEqual({
      answers: [{ selected: ["Red"], custom: undefined }],
    });
  });
});

const sub = (over: Partial<Subagent> = {}): Subagent => ({
  id: "ag-r1-call",
  taskId: "t1",
  runId: "r1",
  parentKind: "antigravity_subagent",
  // The orchestrator stores the launch's title as both.
  agentType: "File Reader",
  description: "File Reader",
  spawnDepth: 1,
  sourcePath: "",
  status: "running",
  startedAt: 1,
  endedAt: null,
  ...over,
});

const tabText = (s: Subagent) =>
  renderToStaticMarkup(<SubagentTab s={s} selected={false} onSelect={() => {}} />)
    .replace(/<[^>]+>/g, "");

describe("an antigravity subagent tab", () => {
  test("is labelled with the subagent's title, once", () => {
    expect(tabText(sub())).toBe("File Reader");
  });

  test("keeps a type and a different description side by side", () => {
    expect(tabText(sub({ parentKind: "subagent", agentType: "research" }))).toBe("research· File Reader");
    expect(tabText(sub({ parentKind: "subagent", agentType: null }))).toBe("agent· File Reader");
  });
});

describe("TranscriptContent", () => {
  const NOTE = "Antigravity reports no output for a subagent.";
  const log = (subagent: Subagent | undefined, empty: boolean) =>
    renderToStaticMarkup(
      <TranscriptContent subagent={subagent} empty={empty}>
        <p>the prompt it was given</p>
      </TranscriptContent>,
    );

  test("an antigravity subagent's log says, once and under its prompt, that no output comes", () => {
    const markup = log(sub(), false);
    expect(markup.split(NOTE)).toHaveLength(2);
    expect(markup.indexOf("the prompt it was given")).toBeGreaterThanOrEqual(0);
    expect(markup.indexOf(NOTE)).toBeGreaterThan(markup.indexOf("the prompt it was given"));
  });

  test("with no prompt it says the same instead of waiting", () => {
    const markup = log(sub(), true);
    expect(markup.split(NOTE)).toHaveLength(2);
    expect(markup).not.toContain("Waiting for the first event");
    expect(markup).not.toContain("the prompt it was given");
  });

  test("other streams show their content, or wait for it, with no note", () => {
    for (const subagent of [undefined, sub({ parentKind: "subagent" }), sub({ parentKind: "copilot_subagent" })]) {
      const full = log(subagent, false);
      expect(full).toContain("the prompt it was given");
      expect(full).not.toContain(NOTE);
      const none = log(subagent, true);
      expect(none).toContain("Waiting for the first event…");
      expect(none).not.toContain(NOTE);
      expect(none).not.toContain("the prompt it was given");
    }
  });
});
