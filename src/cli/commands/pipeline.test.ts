import { test, expect, mock, afterAll, beforeEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgetorClient } from "../api-client.ts";
import type { AgentProfile, Pipeline, PipelineGraph, PipelineRunState, Task } from "../../shared/types.ts";
import type { BundleExportResponse } from "../../shared/bundle.ts";
import type { BundleImportPlan, BundleImportResponse } from "../../shared/bundle-import.ts";
import { newStep } from "../../shared/pipeline.ts";
import { makeTask } from "../test-fixtures.ts";

/**
 * `cmdPipeline` (this file's own `commands/pipeline.ts`) reaches for a client
 * via `getClient(flags)` — same mocking idiom `ls.test.ts`/`show.test.ts`/
 * `agent-profile.test.ts` established: mock `../context.ts` (for
 * `getClient`) and `../output.ts` (to capture `out()`/`printJson()`), with
 * `c.*` wrapped to plain identity functions so rendered text carries no ANSI
 * codes to strip.
 */

import * as realContext from "../context.ts";
import * as realOutput from "../output.ts";

const realContextSnapshot = { ...realContext };
const realOutputSnapshot = { ...realOutput };

let currentClient: AgetorClient | null = null;
const outputs: string[] = [];
const jsonOutputs: unknown[] = [];

void mock.module("../context.ts", () => ({
  ...realContextSnapshot,
  getClient: async () => {
    if (!currentClient) throw new Error("no fake client set for this test");
    return currentClient;
  },
}));

void mock.module("../output.ts", () => ({
  ...realOutputSnapshot,
  isTTY: false,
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
  errln: () => {},
  printJson: (data: unknown) => {
    jsonOutputs.push(data);
  },
}));

afterAll(() => {
  void mock.module("../context.ts", () => realContextSnapshot);
  void mock.module("../output.ts", () => realOutputSnapshot);
});

const {
  cmdPipeline,
  formatPipelineListRow,
  pipelineShowLines,
  pipelineStatusLines,
  parseAdvanceFlags,
  parseRestartFlags,
  parseSpawnFlags,
  findPipelineTaskForCwd,
  parseRetryFlags,
  parseReviewFlags,
  resolveHumanGateRef,
  resolveStepRef,
  resolveActiveStepRef,
  colorRunStatus,
} = await import("./pipeline.ts");

const flags = { json: false, plain: true, noDaemon: true } as unknown as Parameters<typeof cmdPipeline>[1];
const jsonFlags = { ...flags, json: true } as unknown as Parameters<typeof cmdPipeline>[1];

beforeEach(() => {
  outputs.length = 0;
  jsonOutputs.length = 0;
});

// ── fixtures ─────────────────────────────────────────────────────────────

function emptyGraph(): PipelineGraph {
  return { steps: [], edges: [], startStepId: null };
}

function twoStepGraph(): PipelineGraph {
  const a = newStep({ id: "s1", name: "Investigate", agentProfileId: "prof-a" });
  const b = newStep({ id: "s2", name: "Fix", agentProfileId: "prof-b" });
  return {
    steps: [a, b],
    edges: [{ id: "e1", from: "s1", to: "s2", label: "done" }],
    startStepId: "s1",
  };
}

function makePipeline(overrides: Partial<Pipeline> = {}): Pipeline {
  return {
    id: "pipe-123456789",
    name: "Bug fix flow",
    description: "",
    graph: emptyGraph(),
    maxSteps: 25,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeClient(over: Partial<AgetorClient> = {}): AgetorClient {
  return {
    listPipelines: async () => [],
    ...over,
  } as unknown as AgetorClient;
}

// ── task-scoped subcommand fixtures (retry/advance/restart/status) ────────
// `resolveTask` (shared by every task-targeting command) resolves through
// `client.listTasks()`, so these tests stub that instead of `listPipelines`.

// Typed via the shared `makeTask` (L-CLI13) — a `Task` field rename now
// fails typecheck here instead of slipping through an `as unknown as Task`.
function task(over: Partial<Task> = {}): Task {
  return makeTask({
    id: "parent-1",
    title: "Fix the login bug",
    prompt: "p",
    agent: "claude-code",
    column: "running",
    workdir: "/tmp",
    isolation: "worktree",
    pipelineId: "pipe-1",
    ...over,
  });
}

function makeProfile(overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    id: "prof-a",
    name: "Investigator",
    harness: "claude-code",
    model: "opus-5",
    effort: null,
    mode: null,
    speed: "off",
    maxMode: false,
    opencodeServer: "shared",
    instructions: "",
    skills: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function pipelineRun(overrides: Partial<PipelineRunState> = {}): PipelineRunState {
  return {
    pipelineId: "pipe-1",
    pipelineName: "Bug fix flow",
    snapshot: {
      graph: {
        steps: [
          { id: "s1", name: "Investigate", instructions: "", agentProfileId: null, position: { x: 0, y: 0 }, subagents: { profileIds: [], cap: null }, transition: "choose", join: "any" },
          { id: "s2", name: "Fix", instructions: "", agentProfileId: null, position: { x: 0, y: 0 }, subagents: { profileIds: [], cap: null }, transition: "choose", join: "any" },
        ],
        edges: [{ id: "e1", from: "s1", to: "s2", label: "" }],
        startStepId: "s1",
      },
      maxSteps: 25,
      profiles: {},
      capturedAt: 0,
    },
    status: "blocked",
    active: [{ stepId: "s2", taskId: "step-task-1", seq: 2 }],
    joins: {},
    blocked: [{ taskId: "step-task-1", stepId: "s2", kind: "handoff-missing", message: "no <handoff> block found" }],
    history: [
      { seq: 1, stepId: "s1", taskId: "step-task-0", startedAt: 0, endedAt: 1, outcome: "succeeded", handoff: null, nextStepIds: ["s2"] },
    ],
    stepCount: 2,
    startedAt: 0,
    endedAt: null,
    ...overrides,
  };
}

// ── formatPipelineListRow ────────────────────────────────────────────────

test("formatPipelineListRow: id truncated to 8 chars, name, step count, task count", () => {
  const row = formatPipelineListRow(makePipeline({ id: "abcdefgh12345", graph: twoStepGraph(), taskCount: 4 }));
  expect(row).toEqual(["abcdefgh", "Bug fix flow", "2", "4"]);
});

test("formatPipelineListRow: undefined taskCount renders as 0", () => {
  const row = formatPipelineListRow(makePipeline({ taskCount: undefined }));
  expect(row[3]).toBe("0");
});

// ── pipelineShowLines ────────────────────────────────────────────────────

test("pipelineShowLines: an empty pipeline reports 'no steps'", () => {
  const lines = pipelineShowLines(makePipeline());
  expect(lines.join("\n")).toContain("no steps");
  expect(lines[0]).toContain("Bug fix flow");
});

test("pipelineShowLines: description/max-steps/start-step/used-by header line", () => {
  const lines = pipelineShowLines(
    makePipeline({ description: "Fixes reported bugs.", graph: twoStepGraph(), maxSteps: 10, taskCount: 2 }),
  );
  const header = lines.join("\n");
  expect(header).toContain("Fixes reported bugs.");
  expect(header).toContain("max steps: 10");
  expect(header).toContain("start step: Investigate");
  expect(header).toContain("used by: 2 tasks");
});

test("pipelineShowLines: each step prints its profile id, transition/join, and (start) marker on the start step", () => {
  const lines = pipelineShowLines(makePipeline({ graph: twoStepGraph() }));
  const text = lines.join("\n");
  expect(text).toContain("1. Investigate");
  expect(text).toContain("(start)");
  expect(text).toContain("profile: prof-a");
  expect(text).toContain("transition: choose");
  expect(text).toContain("join: any");
  expect(text).toContain("2. Fix");
  expect(text).not.toMatch(/2\. Fix.*\(start\)/s);
});

test("pipelineShowLines: an edge with a label renders 'Target (label)'; a terminal step reports no outgoing edges", () => {
  const lines = pipelineShowLines(makePipeline({ graph: twoStepGraph() }));
  const text = lines.join("\n");
  expect(text).toContain("Fix (done)");
  expect(text).toContain("(terminal — no outgoing edges)");
});

test("pipelineShowLines: an edge with no label renders just the target name", () => {
  const g = twoStepGraph();
  g.edges[0]!.label = "";
  const lines = pipelineShowLines(makePipeline({ graph: g }));
  const text = lines.join("\n");
  expect(text).toContain("→: Fix");
  expect(text).not.toContain("Fix (");
});

test("pipelineShowLines: with a live profile list, a step's profile renders as '<name> (<id>)' and a dangling id as '<id> (missing)'", () => {
  const profiles = [makeProfile({ id: "prof-a", name: "Investigator" })]; // prof-b is NOT defined
  const text = pipelineShowLines(makePipeline({ graph: twoStepGraph() }), profiles).join("\n");
  expect(text).toContain("profile: Investigator (prof-a)");
  expect(text).toContain("profile: prof-b (missing)");
});

test("pipelineShowLines: Agent references and profile names print with control characters escaped", () => {
  // A legacy import keeps a reference nothing matched as it was.
  const g = twoStepGraph();
  g.steps[0]!.agentProfileId = "\u001b]0;pwned\u0007";
  g.steps[1]!.agentProfileId = "prof-a";
  g.steps[1]!.subagents = { profileIds: ["x\u001b[2J"], cap: null };
  const profiles = [makeProfile({ id: "prof-a", name: "Inv\u001b[31mestigator" })];
  for (const list of [profiles, null]) {
    const text = pipelineShowLines(makePipeline({ graph: g }), list).join("\n");
    expect(text).toContain("\\u001b]0;pwned\\u0007");
    expect(text).toContain("x\\u001b[2J");
    expect(text).not.toContain("\u001b]0;");
    expect(text).not.toContain("\u001b[2J");
  }
  const text = pipelineShowLines(makePipeline({ graph: g }), profiles).join("\n");
  expect(text).toContain("Inv\\u001b[31mestigator");
});

test("pipelineShowLines: a null profile list (listing failed) prints bare ids, never a false '(missing)'", () => {
  const text = pipelineShowLines(makePipeline({ graph: twoStepGraph() }), null).join("\n");
  expect(text).toContain("profile: prof-a");
  expect(text).not.toContain("(missing)");
});

test("pipelineShowLines: a step's subagent profiles render resolved by name with the cap", () => {
  const g = twoStepGraph();
  g.steps[0]!.subagents = { profileIds: ["prof-a", "prof-zzz"], cap: 3 };
  const text = pipelineShowLines(makePipeline({ graph: g }), [makeProfile()]).join("\n");
  expect(text).toContain("subagents: Investigator (prof-a), prof-zzz (missing)  (cap 3)");
  // The step with no subagents prints no such line.
  expect(text.split("subagents:").length).toBe(2);
});

test("cmdPipeline show: resolves profile names through listAgentProfiles, and degrades to bare ids when the listing fails", async () => {
  const pipeline = makePipeline({ id: "p1", graph: twoStepGraph() });
  currentClient = makeClient({
    listPipelines: async () => [pipeline],
    listAgentProfiles: async () => [makeProfile({ id: "prof-a", name: "Investigator" })],
  });
  await cmdPipeline(["show", "p1"], flags);
  expect(outputs.join("\n")).toContain("profile: Investigator (prof-a)");
  expect(outputs.join("\n")).toContain("profile: prof-b (missing)");

  outputs.length = 0;
  currentClient = makeClient({
    listPipelines: async () => [pipeline],
    listAgentProfiles: async () => {
      throw new Error("boom");
    },
  });
  await cmdPipeline(["show", "p1"], flags);
  expect(outputs.join("\n")).toContain("profile: prof-a");
  expect(outputs.join("\n")).not.toContain("(missing)");
});

test("colorRunStatus: is exported for `agetor show` (identity under the mocked palette)", () => {
  expect(colorRunStatus("blocked")).toBe("blocked");
  expect(colorRunStatus("done")).toBe("done");
  expect(colorRunStatus("idle")).toBe("idle");
});

test("pipelineShowLines: a step with no bound profile prints 'none'", () => {
  const g = twoStepGraph();
  g.steps[0]!.agentProfileId = null;
  const lines = pipelineShowLines(makePipeline({ graph: g }));
  expect(lines.join("\n")).toContain("profile: none");
});

// ── cmdPipeline: ls ──────────────────────────────────────────────────────

test("cmdPipeline ls: no pipelines -> a dim hint, no table", async () => {
  currentClient = makeClient({ listPipelines: async () => [] });
  await cmdPipeline([], flags);
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).toContain("no pipelines defined");
});

test("cmdPipeline (default subcommand is ls)", async () => {
  currentClient = makeClient({ listPipelines: async () => [] });
  await cmdPipeline([], flags);
  expect(outputs[0]).toContain("no pipelines defined");
});

test("cmdPipeline ls: renders a table row per pipeline", async () => {
  currentClient = makeClient({
    listPipelines: async () => [makePipeline({ id: "p1", name: "Flow A", graph: twoStepGraph(), taskCount: 3 })],
  });
  await cmdPipeline(["ls"], flags);
  const rendered = outputs.join("\n");
  expect(rendered).toContain("Flow A");
  expect(rendered).toContain("p1");
  expect(rendered).toContain("2"); // step count
  expect(rendered).toContain("3"); // task count
});

test("cmdPipeline ls --json: prints the raw array", async () => {
  const pipelines = [makePipeline({ id: "p1" })];
  currentClient = makeClient({ listPipelines: async () => pipelines });
  await cmdPipeline(["ls"], jsonFlags);
  expect(jsonOutputs).toEqual([pipelines]);
});

test("cmdPipeline list: 'list' is an alias for 'ls'", async () => {
  currentClient = makeClient({ listPipelines: async () => [] });
  await cmdPipeline(["list"], flags);
  expect(outputs[0]).toContain("no pipelines defined");
});

// ── cmdPipeline: show ────────────────────────────────────────────────────

test("cmdPipeline show: missing ref throws the usage error", async () => {
  currentClient = makeClient();
  await expect(cmdPipeline(["show"], flags)).rejects.toThrow(/usage: agetor pipeline/);
});

test("cmdPipeline show: unknown ref throws matchPipelineRef's error", async () => {
  currentClient = makeClient({ listPipelines: async () => [makePipeline({ id: "p1", name: "Flow A" })] });
  await expect(cmdPipeline(["show", "does-not-exist"], flags)).rejects.toThrow(/unknown pipeline "does-not-exist"/);
});

test("cmdPipeline show: resolves by id and renders pipelineShowLines", async () => {
  const pipeline = makePipeline({ id: "p1", name: "Flow A", graph: twoStepGraph() });
  currentClient = makeClient({ listPipelines: async () => [pipeline] });
  await cmdPipeline(["show", "p1"], flags);
  expect(outputs).toEqual(pipelineShowLines(pipeline));
});

test("cmdPipeline show: resolves by case-insensitive, trimmed name", async () => {
  const pipeline = makePipeline({ id: "p1", name: "Flow A" });
  currentClient = makeClient({ listPipelines: async () => [pipeline] });
  await cmdPipeline(["show", "  flow a  "], flags);
  expect(outputs[0]).toContain("Flow A");
});

test("cmdPipeline show --json: prints the raw pipeline object", async () => {
  const pipeline = makePipeline({ id: "p1" });
  currentClient = makeClient({ listPipelines: async () => [pipeline] });
  await cmdPipeline(["show", "p1"], jsonFlags);
  expect(jsonOutputs).toEqual([pipeline]);
});

// ── cmdPipeline: rm ──────────────────────────────────────────────────────

test("cmdPipeline rm: missing ref throws the usage error", async () => {
  currentClient = makeClient();
  await expect(cmdPipeline(["rm"], flags)).rejects.toThrow(/usage: agetor pipeline/);
});

test("cmdPipeline rm: resolves the ref and calls deletePipeline with its id", async () => {
  const deleted: string[] = [];
  currentClient = makeClient({
    listPipelines: async () => [makePipeline({ id: "p1", name: "Flow A" })],
    deletePipeline: async (id: string) => {
      deleted.push(id);
    },
  });
  await cmdPipeline(["rm", "Flow A"], flags);
  expect(deleted).toEqual(["p1"]);
  expect(outputs[0]).toContain("removed pipeline");
  expect(outputs[0]).toContain("Flow A");
});

test("cmdPipeline delete: 'delete' is an alias for 'rm'", async () => {
  const deleted: string[] = [];
  currentClient = makeClient({
    listPipelines: async () => [makePipeline({ id: "p1", name: "Flow A" })],
    deletePipeline: async (id: string) => {
      deleted.push(id);
    },
  });
  await cmdPipeline(["delete", "p1"], jsonFlags);
  expect(deleted).toEqual(["p1"]);
  expect(jsonOutputs).toEqual([{ removed: "p1" }]);
});

// ── cmdPipeline: export / import (the agetor bundle) ─────────────────────
// docs/plans/agents-pipelines-import-export.md: `pipeline export|import` are
// shortcuts over the bundle routes (`/bundle/export`, `/bundle/import`); the
// format itself is covered in src/shared/bundle.test.ts and the CLI flag
// parsers/printers in ./bundle.test.ts.

const BUNDLE_TEXT = '{\n  "format": "agetor-bundle",\n  "version": 1\n}\n';

function exportResponse(over: Partial<BundleExportResponse> = {}): BundleExportResponse {
  return {
    text: BUNDLE_TEXT,
    filename: "flow-a.agetor.json",
    warnings: [],
    counts: { agents: 2, pipelines: 1 },
    ...over,
  };
}

function plan(over: Partial<BundleImportPlan> = {}): BundleImportPlan {
  return {
    legacy: false,
    agents: [],
    pipelines: [],
    harnesses: [],
    localHarnesses: [],
    warnings: [],
    blocking: [],
    canImport: true,
    fingerprint: "fp-1",
    ...over,
  };
}

const VALID_BUNDLE = JSON.stringify({
  format: "agetor-bundle",
  version: 1,
  agents: [],
  pipelines: [{ name: "Flow A", graph: { steps: [], edges: [] } }],
});

async function withFile(content: string, fn: (file: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-pipeline-"));
  const file = path.join(dir, "flow-a.agetor.json");
  try {
    await Bun.write(file, content);
    await fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("cmdPipeline export: resolves the ref and prints the bundle text the core built", async () => {
  const requests: unknown[] = [];
  currentClient = makeClient({
    listPipelines: async () => [makePipeline({ id: "p1", name: "Flow A" })],
    exportBundle: async (sel) => {
      requests.push(sel);
      return exportResponse();
    },
  });
  await cmdPipeline(["export", "flow a"], flags);
  expect(requests).toEqual([{ agentIds: [], pipelineIds: ["p1"] }]);
  expect(outputs).toEqual([BUNDLE_TEXT.replace(/\n$/, "")]);
});

test("cmdPipeline export --out <existing file>: refuses to overwrite without --force (and never hits the network)", async () => {
  await withFile("{}", async (file) => {
    let listed = false;
    currentClient = makeClient({
      listPipelines: async () => {
        listed = true;
        return [makePipeline({ id: "p1" })];
      },
      exportBundle: async () => exportResponse(),
    });
    await expect(cmdPipeline(["export", "p1", "--out", file], flags)).rejects.toThrow(/refusing to overwrite .*--force/);
    expect(listed).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("{}");

    await cmdPipeline(["export", "p1", "--out", file, "--force"], flags);
    expect(readFileSync(file, "utf8")).toBe(BUNDLE_TEXT);
    expect(outputs.join("\n")).toContain(`wrote 2 Agents, 1 Pipeline to ${file}`);
  });
});

test("cmdPipeline export|import: handle the file before connecting to the core", async () => {
  await withFile("{}", async (file) => {
    currentClient = null; // reaching getClient would fail with "no fake client"
    await expect(cmdPipeline(["export", "p1", "--out", file], flags)).rejects.toThrow(/refusing to overwrite/);
    await expect(cmdPipeline(["import", `${file}.missing`], flags)).rejects.toThrow(/no such file/);
    await expect(cmdPipeline(["import", file], flags)).rejects.toThrow(/can't import/);
  });
});

test("cmdPipeline export --out -: prints to stdout (symmetry with `import -`)", async () => {
  currentClient = makeClient({
    listPipelines: async () => [makePipeline({ id: "p1", name: "Flow A" })],
    exportBundle: async () => exportResponse(),
  });
  await cmdPipeline(["export", "p1", "--out", "-"], flags);
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).not.toContain("wrote");
});

test("cmdPipeline export: missing ref, selection flags and unknown flags throw the usage error", async () => {
  currentClient = makeClient();
  await expect(cmdPipeline(["export"], flags)).rejects.toThrow(/usage: agetor pipeline export/);
  await expect(cmdPipeline(["export", "p1", "--all"], flags)).rejects.toThrow(/usage: agetor pipeline export/);
  await expect(cmdPipeline(["export", "p1", "--frobnicate"], flags)).rejects.toThrow(/usage: agetor pipeline export/);
});

test("cmdPipeline export: a core without the bundle routes gets an explicit hint", async () => {
  const { ApiError } = await import("../api-client.ts");
  currentClient = makeClient({
    listPipelines: async () => [makePipeline({ id: "p1" })],
    exportBundle: async () => {
      throw new ApiError(404, { error: "not found" }, "not found");
    },
  });
  await expect(cmdPipeline(["export", "p1"], flags)).rejects.toThrow(/older than this CLI/);
});

test("cmdPipeline import: missing file argument throws the usage error", async () => {
  currentClient = makeClient();
  await expect(cmdPipeline(["import"], flags)).rejects.toThrow(/usage: agetor pipeline import/);
});

test("cmdPipeline import: sends the file text with --name as singleName and prints the result", async () => {
  await withFile(VALID_BUNDLE, async (file) => {
    const sent: { text: string; options: unknown }[] = [];
    currentClient = makeClient({
      importBundle: async (text: string, options) => {
        sent.push({ text, options });
        return {
          agents: [],
          pipelines: [makePipeline({ id: "new-id", name: "Renamed flow" })],
          enabledHarnesses: [],
          warnings: [],
          plan: plan(),
        } satisfies BundleImportResponse;
      },
    });
    await cmdPipeline(["import", file, "--name", "Renamed flow"], flags);
    expect(sent).toEqual([{ text: VALID_BUNDLE, options: { singleName: "Renamed flow" } }]);
    const rendered = outputs.join("\n");
    expect(rendered).toContain("imported 1 Pipeline");
    expect(rendered).toContain("Renamed flow");
  });
});

test("cmdPipeline import: a legacy pipeline file is still accepted and sent as-is", async () => {
  const legacy = JSON.stringify({ name: "Old", graph: twoStepGraph() });
  await withFile(legacy, async (file) => {
    const texts: string[] = [];
    currentClient = makeClient({
      importBundle: async (text: string) => {
        texts.push(text);
        return { agents: [], pipelines: [makePipeline({ id: "n", name: "Old" })], enabledHarnesses: [], warnings: [], plan: plan({ legacy: true }) };
      },
    });
    await cmdPipeline(["import", file], flags);
    expect(texts).toEqual([legacy]);
  });
});

test("cmdPipeline import --json: prints the raw import result", async () => {
  await withFile(VALID_BUNDLE, async (file) => {
    const result: BundleImportResponse = {
      agents: [],
      pipelines: [makePipeline({ id: "new-id" })],
      enabledHarnesses: [],
      warnings: [{ code: "step-without-agent", message: "w" }],
      plan: plan(),
    };
    currentClient = makeClient({ importBundle: async () => result });
    await cmdPipeline(["import", file], jsonFlags);
    expect(jsonOutputs).toEqual([result]);
  });
});

test("cmdPipeline import: a blocked import prints the plan's blocking issues plus a hint and fails", async () => {
  const { ApiError } = await import("../api-client.ts");
  await withFile(VALID_BUNDLE, async (file) => {
    const unknownKind = { code: "unknown-kind", message: 'Agent "X" uses a "grok" harness' };
    const blocked = plan({
      agents: [
        {
          key: "x",
          sourceName: "X",
          name: "X",
          renamed: false,
          fileHarness: { id: "grok-2", kind: "grok" as never, label: "Grok" },
          resolution: "unresolved",
          harnessId: null,
          harnessKind: null,
          harnessLabel: null,
          candidateHarnessIds: ["claude-code"],
          model: "grok-5",
          effort: null,
          mode: null,
          speed: "off",
          maxMode: false,
          opencodeServer: "shared",
          instructions: "",
          skills: [],
          warnings: [],
          errors: [unknownKind],
        },
      ],
      blocking: [unknownKind],
      canImport: false,
      localHarnesses: [
        { id: "claude-code", kind: "claude-code", label: "Claude Code", isBuiltin: true, enabled: true, available: true, loggedIn: null, reason: null, installHint: null },
      ],
    });
    currentClient = makeClient({
      importBundle: async () => {
        throw new ApiError(409, { error: "blocked", plan: blocked }, "blocked");
      },
    });
    await expect(cmdPipeline(["import", file], flags)).rejects.toThrow(/nothing was imported/);
    const rendered = outputs.join("\n");
    expect(rendered).toContain('✗ Agent "X" uses a "grok" harness');
    expect(rendered).toContain(
      "hint: map grok-2 to a local harness with --harness-map grok-2=<localHarnessId> — it can use: claude-code (claude-code)",
    );
  });
});

test("cmdPipeline import --dry-run: previews without importing", async () => {
  await withFile(VALID_BUNDLE, async (file) => {
    let imported = false;
    currentClient = makeClient({
      previewBundleImport: async () => plan({ warnings: [{ code: "harness-fallback", message: "falls back" }] }),
      importBundle: async () => {
        imported = true;
        throw new Error("should not import");
      },
    });
    await cmdPipeline(["import", file, "--dry-run"], flags);
    expect(imported).toBe(false);
    const rendered = outputs.join("\n");
    expect(rendered).toContain("dry run — nothing was imported");
    expect(rendered).toContain("! falls back");
  });
});

test("cmdPipeline import: an invalid file throws without calling the core", async () => {
  await withFile("not json", async (file) => {
    let called = false;
    currentClient = makeClient({
      importBundle: async () => {
        called = true;
        throw new Error("unreachable");
      },
    });
    await expect(cmdPipeline(["import", file], flags)).rejects.toThrow(/can't import .*invalid JSON/);
    expect(called).toBe(false);
  });
});

test("cmdPipeline import: an unknown flag throws the usage error", async () => {
  await withFile(VALID_BUNDLE, async (file) => {
    currentClient = makeClient();
    await expect(cmdPipeline(["import", file, "--nmae", "x"], flags)).rejects.toThrow(/usage: agetor pipeline import/);
  });
});

// ── cmdPipeline: unknown subcommand ──────────────────────────────────────

test("cmdPipeline: an unrecognized subcommand throws", async () => {
  currentClient = makeClient();
  await expect(cmdPipeline(["frobnicate"], flags)).rejects.toThrow(/unknown pipeline subcommand: frobnicate/);
});

// ── resolveStepRef ───────────────────────────────────────────────────────

test("resolveStepRef: resolves by exact step id", () => {
  const g = pipelineRun().snapshot!.graph;
  expect(resolveStepRef(g, "s2")).toBe("s2");
});

test("resolveStepRef: resolves by case-insensitive, trimmed name", () => {
  const g = pipelineRun().snapshot!.graph;
  expect(resolveStepRef(g, "  fix  ")).toBe("s2");
});

test("resolveStepRef: resolves by an edge label (case-insensitive, trimmed) to the edge's TARGET step — parity with resolveNextSteps", () => {
  const g = twoStepGraph(); // e1: s1 → s2, label "done"
  expect(resolveStepRef(g, " DONE ")).toBe("s2");
});

test("resolveStepRef: precedence is name, then id, then label", () => {
  const g: PipelineGraph = {
    steps: [
      newStep({ id: "go", name: "Start" }),
      newStep({ id: "s2", name: "go" }), // NAME "go" collides with step id "go" — name wins
      newStep({ id: "s3", name: "Third" }),
    ],
    edges: [{ id: "e1", from: "go", to: "s3", label: "s2" }], // LABEL "s2" collides with step id "s2" — id wins
    startStepId: "go",
  };
  expect(resolveStepRef(g, "go")).toBe("s2");
  expect(resolveStepRef(g, "s2")).toBe("s2");
  expect(resolveStepRef(g, "s3")).toBe("s3");
});

test("resolveStepRef: a label shared by edges into different targets is ambiguous", () => {
  const g: PipelineGraph = {
    steps: [newStep({ id: "a", name: "A" }), newStep({ id: "b", name: "B" }), newStep({ id: "c", name: "C" })],
    edges: [
      { id: "e1", from: "a", to: "b", label: "next" },
      { id: "e2", from: "a", to: "c", label: "next" },
    ],
    startStepId: "a",
  };
  expect(() => resolveStepRef(g, "next")).toThrow(/ambiguous edge label "next": leads to B, C/);
});

test("resolveStepRef: an unknown ref throws, listing every step name", () => {
  const g = pipelineRun().snapshot!.graph;
  expect(() => resolveStepRef(g, "nope")).toThrow(/unknown step "nope" — steps: Investigate, Fix/);
});

test("resolveStepRef: an ambiguous name throws listing the matches", () => {
  const g: PipelineGraph = {
    steps: [
      newStep({ id: "a1", name: "Review" }),
      newStep({ id: "a2", name: "review" }), // duplicate name at the graph level isn't possible via
    ],                                        // validatePipelineGraph, but resolveStepRef stays defensive
    edges: [],
    startStepId: "a1",
  };
  expect(() => resolveStepRef(g, "review")).toThrow(/ambiguous step "review"/);
});

// ── resolveActiveStepRef ─────────────────────────────────────────────────

test("resolveActiveStepRef: resolves by exact task id", () => {
  const run = pipelineRun({ active: [{ stepId: "s2", taskId: "step-task-12345678", seq: 2 }] });
  expect(resolveActiveStepRef(run, "step-task-12345678")).toBe("step-task-12345678");
});

test("resolveActiveStepRef: resolves by a unique prefix of an active task id", () => {
  const run = pipelineRun({ active: [{ stepId: "s2", taskId: "step-task-12345678", seq: 2 }] });
  expect(resolveActiveStepRef(run, "step-task-1234")).toBe("step-task-12345678");
});

test("resolveActiveStepRef: an ambiguous prefix throws, listing every active execution's short id + step name", () => {
  const run = pipelineRun({
    active: [
      { stepId: "s1", taskId: "step-task-aaa111", seq: 1 },
      { stepId: "s2", taskId: "step-task-aaa222", seq: 2 },
    ],
  });
  expect(() => resolveActiveStepRef(run, "step-task-aaa")).toThrow(/is ambiguous among active executions/);
  try {
    resolveActiveStepRef(run, "step-task-aaa");
    throw new Error("expected to throw");
  } catch (err) {
    const msg = (err as Error).message;
    expect(msg).toContain("Investigate");
    expect(msg).toContain("Fix");
  }
});

test("resolveActiveStepRef: no matching active execution throws, listing candidates", () => {
  const run = pipelineRun({ active: [{ stepId: "s2", taskId: "step-task-12345678", seq: 2 }] });
  expect(() => resolveActiveStepRef(run, "nope")).toThrow(/no active execution matches "nope"/);
});

test("resolveActiveStepRef: no active executions at all reports '(no active executions)'", () => {
  const run = pipelineRun({ active: [] });
  expect(() => resolveActiveStepRef(run, "nope")).toThrow(/\(no active executions\)/);
});

test("resolveActiveStepRef: an empty or whitespace-only ref is rejected outright, not matched against everything", () => {
  // `"anything".startsWith("")` is always true, so a blank `--from ""` must
  // not silently "resolve" to the first active execution.
  const run = pipelineRun({
    active: [
      { stepId: "s1", taskId: "step-task-aaa111", seq: 1 },
      { stepId: "s2", taskId: "step-task-aaa222", seq: 2 },
    ],
  });
  expect(() => resolveActiveStepRef(run, "")).toThrow(/non-empty task id/);
  expect(() => resolveActiveStepRef(run, "   ")).toThrow(/non-empty task id/);
});

// ── parseAdvanceFlags ────────────────────────────────────────────────────

test("parseAdvanceFlags: --next is repeatable", () => {
  expect(parseAdvanceFlags(["--next", "Fix", "--next", "Verify"])).toEqual({
    next: ["Fix", "Verify"],
    finish: false,
  });
});

test("parseAdvanceFlags: --finish sets the flag", () => {
  expect(parseAdvanceFlags(["--finish"])).toEqual({ next: [], finish: true });
});

test("parseAdvanceFlags: --from <task-id>", () => {
  expect(parseAdvanceFlags(["--from", "step-task-1"])).toEqual({ next: [], finish: false, from: "step-task-1" });
});

test("parseAdvanceFlags: no flags -> empty next, finish false, from undefined", () => {
  expect(parseAdvanceFlags([])).toEqual({ next: [], finish: false });
});

test("parseAdvanceFlags: an unknown flag throws the pipeline-advance usage error, instead of being silently ignored", () => {
  expect(() => parseAdvanceFlags(["--frmo", "step-task-1"])).toThrow(/usage: agetor pipeline advance/);
  expect(() => parseAdvanceFlags(["--next", "Fix", "--bogus"])).toThrow(/usage: agetor pipeline advance/);
});

// ── parseRetryFlags ──────────────────────────────────────────────────────

test("parseRetryFlags: --from <task-id>", () => {
  expect(parseRetryFlags(["--from", "step-task-1"])).toEqual({ from: "step-task-1" });
});

test("parseRetryFlags: no flags -> from undefined", () => {
  expect(parseRetryFlags([])).toEqual({});
});

test("parseRetryFlags: an unknown flag throws the pipeline-retry usage error, instead of being silently ignored", () => {
  expect(() => parseRetryFlags(["--bogus"])).toThrow(/usage: agetor pipeline retry/);
});

// ── parseRestartFlags ────────────────────────────────────────────────────

test("parseRestartFlags: --from and --note", () => {
  expect(parseRestartFlags(["--from", "Senior Engineer", "--note", "tighten the review"])).toEqual({
    from: "Senior Engineer",
    note: "tighten the review",
  });
});

test("parseRestartFlags: no flags -> {}", () => {
  expect(parseRestartFlags([])).toEqual({});
});

test("parseRestartFlags: an unknown flag throws the pipeline-restart usage error", () => {
  expect(() => parseRestartFlags(["--bogus"])).toThrow(/usage: agetor pipeline restart/);
});

// ── parseSpawnFlags / findPipelineTaskForCwd ─────────────────────────────

test("parseSpawnFlags: every flag", () => {
  expect(parseSpawnFlags(["--pipeline", "feature", "--fresh", "--repo", "api", "--note", "n", "--no-start"])).toEqual({
    pipeline: "feature",
    fresh: true,
    repo: "api",
    note: "n",
    noStart: true,
  });
});

test("parseSpawnFlags: --pipeline is required, unknown flags throw, --repo needs --fresh", () => {
  expect(() => parseSpawnFlags([])).toThrow(/usage: agetor pipeline spawn/);
  expect(() => parseSpawnFlags(["--pipeline", "x", "--bogus"])).toThrow(/usage: agetor pipeline spawn/);
  expect(() => parseSpawnFlags(["--pipeline", "x", "--repo", "api"])).toThrow(/--repo only applies with --fresh/);
});

test("findPipelineTaskForCwd: a step's shared worktree maps to its parent; the deepest workspace wins", () => {
  const tasks = [
    task({ id: "parent-1", workdir: "/repo", worktreePath: "/wt/parent-1" }),
    task({ id: "step-1", pipelineId: null, pipelineParentId: "parent-1", workdir: "/wt/parent-1", isolation: "none" }),
    task({ id: "parent-2", workdir: "/repo", worktreePath: "/wt/parent-2" }),
    task({ id: "plain", pipelineId: null, workdir: "/wt/parent-2/sub" }),
  ];
  expect(findPipelineTaskForCwd(tasks, ["/wt/parent-1/src"])).toBe("parent-1");
  // A non-pipeline task's deeper folder doesn't count.
  expect(findPipelineTaskForCwd(tasks, ["/wt/parent-2/sub/x"])).toBe("parent-2");
  // The resolved path (the second entry) matches too.
  expect(findPipelineTaskForCwd(tasks, ["/link", "/wt/parent-2"])).toBe("parent-2");
});

test("findPipelineTaskForCwd: no match, or a checkout two pipeline tasks share, asks for the task", () => {
  const tasks = [
    task({ id: "parent-1", workdir: "/repo", worktreePath: null, isolation: "none" }),
    task({ id: "parent-2", workdir: "/repo", worktreePath: null, isolation: "none" }),
  ];
  expect(() => findPipelineTaskForCwd(tasks, ["/elsewhere"])).toThrow(/no pipeline task's workspace/);
  expect(() => findPipelineTaskForCwd(tasks, ["/repo/src"])).toThrow(/several pipeline tasks \(parent-1, parent-2\)/);
  // `/repo-other` is not inside `/repo`.
  expect(() => findPipelineTaskForCwd(tasks, ["/repo-other"])).toThrow(/no pipeline task's workspace/);
});

// ── pipelineStatusLines ──────────────────────────────────────────────────

test("pipelineStatusLines: a task that never ran its pipeline reports so", () => {
  const lines = pipelineStatusLines(task({ pipelineRun: null }), []);
  expect(lines.join("\n")).toContain("pipeline has never run");
});

test("pipelineStatusLines: status/progress header, blocked, active, and history sections", () => {
  const t = task({ pipelineRun: pipelineRun() });
  const lines = pipelineStatusLines(t, []);
  const text = lines.join("\n");
  expect(text).toContain("Fix the login bug");
  expect(text).toContain("Bug fix flow");
  expect(text).toContain("blocked");
  expect(text).toContain("no <handoff> block found");
  expect(text).toContain("active");
  expect(text).toContain("Fix"); // active step s2's name
  expect(text).toContain("history");
  expect(text).toContain("Investigate"); // history entry s1's name
  expect(text).toContain("succeeded");
});

test("pipelineStatusLines: a looping done run prints Done with its run counts", () => {
  const run = pipelineRun();
  // s1 ran three times and s2 twice; both distinct steps finished.
  const rec = (seq: number, stepId: string) => ({
    seq, stepId, taskId: `t${seq}`, startedAt: seq, endedAt: seq + 1, outcome: "succeeded" as const, handoff: null, nextStepIds: [],
  });
  const done = { ...run, status: "done" as const, active: [], blocked: [], history: [rec(1, "s1"), rec(2, "s2"), rec(3, "s1"), rec(4, "s1"), rec(5, "s2")] };
  const text = pipelineStatusLines(task({ pipelineRun: done }), []).join("\n");
  expect(text).toContain("steps: ✓ Done (5 step runs · 3 re-runs)");
});

test("pipelineStatusLines: the task title and block messages are free text (escapeFreeText)", () => {
  const run = pipelineRun();
  const t = task({
    title: "رفع\u200cاشکال",
    pipelineRun: { ...run, blocked: [{ ...run.blocked[0]!, message: "a\nb\u001b[31m" }] },
  });
  const text = pipelineStatusLines(t, []).join("\n");
  // A Persian half-space prints as text, not as \u200c …
  expect(text).toContain("رفع\u200cاشکال");
  expect(text).not.toContain("\\u200c");
  // … and a block message's line break folds to a space, its ESC escaped.
  expect(text).toContain("a b\\u001b[31m");
  expect(text).not.toContain("\\u000a");
});

test("pipelineStatusLines: an active step's own live column is shown when its step task is known", () => {
  const t = task({ pipelineRun: pipelineRun() });
  const steps = [task({ id: "step-task-1", column: "blocked", pipelineId: undefined })];
  const lines = pipelineStatusLines(t, steps);
  expect(lines.join("\n")).toContain("blocked");
});

test("pipelineStatusLines: each execution lists its helpers (persona, status, task id), never as steps", () => {
  const base = pipelineRun();
  const helper = (taskId: string, persona: string, status: "running" | "succeeded" | "failed" | "cancelled") => ({
    taskId, profileId: `prof-${persona}`, persona, task: "look", status,
  });
  const round = (seq: number, helpers: ReturnType<typeof helper>[]) => ({
    seq, requestedAt: 0, source: "block" as const, nonce: "0a1b2c3d", helpers, rejected: [], deliveredAt: null,
  });
  const run = pipelineRun({
    history: [
      { ...base.history[0]!, delegations: [round(1, [helper("aaaaaaaa-1", "Docs\u001b[2J", "succeeded")])] },
      {
        seq: 2, stepId: "s2", taskId: "step-task-1", startedAt: 1, endedAt: null, outcome: null, handoff: null,
        nextStepIds: [],
        delegations: [
          round(1, [helper("bbbbbbbb-1", "Reviewer", "failed"), helper("cccccccc-1", "Reviewer", "cancelled")]),
          round(2, [helper("dddddddd-1", "Tester", "running"), helper("eeeeeeee-1", "", "running")]),
        ],
      },
    ],
  });
  const steps = [
    task({ id: "step-task-1", column: "review", pipelineId: undefined }),
    task({ id: "dddddddd-1", column: "blocked", pipelineId: undefined, helperOfTaskId: "step-task-1" }),
    task({ id: "eeeeeeee-1", column: "running", pipelineId: undefined, helperOfTaskId: "step-task-1" }),
  ];

  const lines = pipelineStatusLines(task({ pipelineRun: run }), steps);
  const at = (needle: string) => {
    const i = lines.findIndex((l) => l.includes(needle));
    expect(i).toBeGreaterThanOrEqual(0);
    return i;
  };

  expect(lines[at("aaaaaaaa")]).toBe("       ↳ helper Docs\\u001b[2J  succeeded  aaaaaaaa");
  expect(lines[at("bbbbbbbb")]).toBe("       ↳ helper Reviewer  failed  bbbbbbbb");
  expect(lines[at("cccccccc")]).toBe("       ↳ helper Reviewer  cancelled  cccccccc");
  // A running helper waiting on an answer shows its column; a running one doesn't repeat itself.
  expect(lines[at("dddddddd")]).toBe("       ↳ helper Tester  running  dddddddd  blocked");
  expect(lines[at("eeeeeeee")]).toBe("       ↳ helper prof-  running  eeeeeeee");
  // Under their own execution, in round order.
  expect(at("1. Investigate")).toBeLessThan(at("aaaaaaaa"));
  expect(at("aaaaaaaa")).toBeLessThan(at("2. Fix"));
  expect(at("2. Fix")).toBeLessThan(at("bbbbbbbb"));
  expect(at("cccccccc")).toBeLessThan(at("dddddddd"));
  // The active section lists the step execution only.
  const active = lines.slice(at("active:") + 1, at("history (oldest first):")).filter((l) => l !== "");
  expect(active).toEqual(["    ▸ Fix  step-tas  review"]);
});

test("pipelineStatusLines: history rows print the response kind and (reminded) when set", () => {
  const t = task({
    pipelineRun: pipelineRun({
      history: [
        {
          seq: 1,
          stepId: "s1",
          taskId: "step-task-0",
          startedAt: 0,
          endedAt: 1,
          outcome: "succeeded",
          handoff: null,
          nextStepIds: ["s2"],
          responseKind: "handoff",
        },
        {
          seq: 2,
          stepId: "s2",
          taskId: "step-task-1",
          startedAt: 1,
          endedAt: null,
          outcome: null,
          handoff: null,
          nextStepIds: [],
          responseKind: "handoff-missing",
          reminder: { at: 5, reason: "handoff-missing", runId: "run-1", detail: "still no valid handoff", delivered: true },
        },
      ],
    }),
  });
  const text = pipelineStatusLines(t, []).join("\n");
  expect(text).toContain("[handoff]");
  expect(text).toContain("[handoff-missing]");
  expect(text).toContain("(reminder sent)");
});

test("pipelineStatusLines: a reminder recorded with delivered:false prints (reminder failed) instead", () => {
  const t = task({
    pipelineRun: pipelineRun({
      history: [
        {
          seq: 1,
          stepId: "s1",
          taskId: "step-task-0",
          startedAt: 0,
          endedAt: null,
          outcome: null,
          handoff: null,
          nextStepIds: [],
          responseKind: "handoff-missing",
          reminder: { at: 5, reason: "handoff-missing", runId: "run-1", detail: "still no valid handoff", delivered: false },
        },
      ],
    }),
  });
  const text = pipelineStatusLines(t, []).join("\n");
  expect(text).toContain("(reminder failed)");
  expect(text).not.toContain("(reminder sent)");
});

test("pipelineStatusLines: prints the dim handoff-source tag only when the handoff came from another run", () => {
  const base = {
    seq: 1,
    stepId: "s1",
    taskId: "step-task-0",
    startedAt: 0,
    endedAt: 1,
    outcome: "succeeded" as const,
    handoff: null,
    nextStepIds: [],
  };
  const t = task({
    pipelineRun: pipelineRun({
      history: [
        { ...base, handoffRunId: "0123456789abcdef", handoffFromOtherRun: true },
        { ...base, seq: 2, handoffRunId: "fedcba9876543210", handoffFromOtherRun: false },
        { ...base, seq: 3, handoffFromOtherRun: true },
        { ...base, seq: 4 },
      ],
    }),
  });
  const lines = pipelineStatusLines(t, []);
  const row = (n: number) => lines.find((l) => l.includes(`    ${n}. `)) ?? "";
  expect(row(1)).toContain("(handoff from run 01234567)");
  expect(row(1)).not.toContain("0123456789abcdef");
  expect(row(2)).not.toContain("handoff from run");
  expect(row(3)).not.toContain("handoff from run");
  expect(row(4)).not.toContain("handoff from run");
});

test("pipelineStatusLines: a history row with no responseKind/reminder omits both notes", () => {
  const t = task({ pipelineRun: pipelineRun() });
  const lines = pipelineStatusLines(t, []);
  const historyLine = lines.find((l) => l.includes("1. Investigate"));
  expect(historyLine).toBeDefined();
  expect(historyLine).not.toContain("[");
  expect(historyLine).not.toContain("(reminded)");
});

// ── cmdPipeline: retry (task-scoped) ─────────────────────────────────────

test("cmdPipeline retry: missing ref throws the usage error", async () => {
  currentClient = makeClient({ listTasks: async () => [] });
  await expect(cmdPipeline(["retry"], flags)).rejects.toThrow(/usage: agetor pipeline retry/);
});

test("cmdPipeline retry: a non-pipeline task throws", async () => {
  currentClient = makeClient({ listTasks: async () => [task({ pipelineId: null })] });
  await expect(cmdPipeline(["retry", "parent-1"], flags)).rejects.toThrow(/is not a pipeline task/);
});

test("cmdPipeline retry: a bad flag fails BEFORE any task lookup (no network round-trip)", async () => {
  let listed = false;
  currentClient = makeClient({
    listTasks: async () => {
      listed = true;
      return [task()];
    },
  });
  await expect(cmdPipeline(["retry", "parent-1", "--bogus"], flags)).rejects.toThrow(/usage: agetor pipeline retry .*--from/);
  expect(listed).toBe(false);
});

test("cmdPipeline retry: a step task id (pipelineParentId set) is refused, pointing at the parent", async () => {
  currentClient = makeClient({
    listTasks: async () => [task({ id: "step-task-1", pipelineId: null, pipelineParentId: "parent-12345678" })],
  });
  await expect(cmdPipeline(["retry", "step-task-1"], flags)).rejects.toThrow(
    /"step-task-1" is a step task of pipeline task parent-1 — target that id instead/,
  );
});

test("cmdPipeline status: a step task id is refused too (every task-scoped subcommand shares the guard)", async () => {
  currentClient = makeClient({
    listTasks: async () => [task({ id: "step-task-1", pipelineId: null, pipelineParentId: "parent-12345678" })],
  });
  await expect(cmdPipeline(["status", "step-task-1"], flags)).rejects.toThrow(/is a step task of pipeline task parent-1/);
});

test("cmdPipeline retry: resolves the task and calls retryPipeline", async () => {
  const retried: string[] = [];
  currentClient = makeClient({
    listTasks: async () => [task()],
    retryPipeline: async (id: string) => {
      retried.push(id);
      return task();
    },
  });
  await cmdPipeline(["retry", "parent-1"], flags);
  expect(retried).toEqual(["parent-1"]);
  expect(outputs[0]).toContain("retrying pipeline");
});

test("cmdPipeline retry --json: prints the raw task", async () => {
  const updated = task({ column: "running" });
  currentClient = makeClient({ listTasks: async () => [task()], retryPipeline: async () => updated });
  await cmdPipeline(["retry", "parent-1"], jsonFlags);
  expect(jsonOutputs).toEqual([updated]);
});

test("cmdPipeline retry --from <task-id>: resolves against the run's active executions and forwards it", async () => {
  const calls: Array<{ id: string; targetTaskId: string | undefined }> = [];
  currentClient = makeClient({
    listTasks: async () => [task({ pipelineRun: pipelineRun() })],
    retryPipeline: async (id: string, targetTaskId?: string) => {
      calls.push({ id, targetTaskId });
      return task();
    },
  });
  await cmdPipeline(["retry", "parent-1", "--from", "step-task-1"], flags);
  expect(calls).toEqual([{ id: "parent-1", targetTaskId: "step-task-1" }]);
});

test("cmdPipeline retry --from <prefix>: a unique prefix of an active task id resolves too", async () => {
  const calls: Array<{ id: string; targetTaskId: string | undefined }> = [];
  currentClient = makeClient({
    listTasks: async () => [task({ pipelineRun: pipelineRun() })],
    retryPipeline: async (id: string, targetTaskId?: string) => {
      calls.push({ id, targetTaskId });
      return task();
    },
  });
  await cmdPipeline(["retry", "parent-1", "--from", "step-task-"], flags);
  expect(calls).toEqual([{ id: "parent-1", targetTaskId: "step-task-1" }]);
});

test("cmdPipeline retry --from with no matching active execution throws", async () => {
  currentClient = makeClient({ listTasks: async () => [task({ pipelineRun: pipelineRun() })] });
  await expect(cmdPipeline(["retry", "parent-1", "--from", "nope"], flags)).rejects.toThrow(
    /no active execution matches "nope"/,
  );
});

test("cmdPipeline retry --from before a first Run (no pipelineRun) throws", async () => {
  currentClient = makeClient({ listTasks: async () => [task({ pipelineRun: null })] });
  await expect(cmdPipeline(["retry", "parent-1", "--from", "step-task-1"], flags)).rejects.toThrow(
    /pipeline has never run — nothing to retry/,
  );
});

test("cmdPipeline retry without --from omits targetTaskId (retries everything eligible)", async () => {
  const calls: Array<{ id: string; targetTaskId: string | undefined }> = [];
  currentClient = makeClient({
    listTasks: async () => [task({ pipelineRun: pipelineRun() })],
    retryPipeline: async (id: string, targetTaskId?: string) => {
      calls.push({ id, targetTaskId });
      return task();
    },
  });
  await cmdPipeline(["retry", "parent-1"], flags);
  expect(calls).toEqual([{ id: "parent-1", targetTaskId: undefined }]);
});

// ── cmdPipeline: advance (task-scoped) ───────────────────────────────────

test("cmdPipeline advance: missing ref throws the usage error", async () => {
  currentClient = makeClient({ listTasks: async () => [] });
  await expect(cmdPipeline(["advance"], flags)).rejects.toThrow(/usage: agetor pipeline advance/);
});

test("cmdPipeline advance: neither --next nor --finish throws the usage error", async () => {
  currentClient = makeClient({ listTasks: async () => [task({ pipelineRun: pipelineRun() })] });
  await expect(cmdPipeline(["advance", "parent-1"], flags)).rejects.toThrow(/usage: agetor pipeline advance/);
});

test("cmdPipeline advance: --next and --finish together throws", async () => {
  currentClient = makeClient({ listTasks: async () => [task({ pipelineRun: pipelineRun() })] });
  await expect(
    cmdPipeline(["advance", "parent-1", "--next", "Fix", "--finish"], flags),
  ).rejects.toThrow(/mutually exclusive/);
});

test("cmdPipeline advance: --finish sends nextStepIds: null", async () => {
  const bodies: unknown[] = [];
  currentClient = makeClient({
    listTasks: async () => [task({ pipelineRun: pipelineRun() })],
    advancePipeline: async (id: string, body: unknown) => {
      bodies.push({ id, body });
      return task();
    },
  });
  await cmdPipeline(["advance", "parent-1", "--finish"], flags);
  expect(bodies).toEqual([{ id: "parent-1", body: { nextStepIds: null } }]);
  expect(outputs[0]).toContain("advanced pipeline");
});

test("cmdPipeline advance: --next <name> resolves against the run's snapshot graph", async () => {
  const bodies: unknown[] = [];
  currentClient = makeClient({
    listTasks: async () => [task({ pipelineRun: pipelineRun() })],
    advancePipeline: async (id: string, body: unknown) => {
      bodies.push({ id, body });
      return task();
    },
  });
  await cmdPipeline(["advance", "parent-1", "--next", "Fix"], flags);
  expect(bodies).toEqual([{ id: "parent-1", body: { nextStepIds: ["s2"] } }]);
});

test("cmdPipeline advance: --next by step id works too", async () => {
  const bodies: unknown[] = [];
  currentClient = makeClient({
    listTasks: async () => [task({ pipelineRun: pipelineRun() })],
    advancePipeline: async (id: string, body: unknown) => {
      bodies.push({ id, body });
      return task();
    },
  });
  await cmdPipeline(["advance", "parent-1", "--next", "s2"], flags);
  expect(bodies).toEqual([{ id: "parent-1", body: { nextStepIds: ["s2"] } }]);
});

test("cmdPipeline advance: --next by edge label resolves to the edge's target step", async () => {
  const bodies: unknown[] = [];
  const run = pipelineRun();
  run.snapshot!.graph.edges[0]!.label = "fix it";
  currentClient = makeClient({
    listTasks: async () => [task({ pipelineRun: run })],
    advancePipeline: async (id: string, body: unknown) => {
      bodies.push({ id, body });
      return task();
    },
  });
  await cmdPipeline(["advance", "parent-1", "--next", "Fix It"], flags);
  expect(bodies).toEqual([{ id: "parent-1", body: { nextStepIds: ["s2"] } }]);
});

test("cmdPipeline advance: a bad flag fails BEFORE any task lookup (no network round-trip)", async () => {
  let listed = false;
  currentClient = makeClient({
    listTasks: async () => {
      listed = true;
      return [task({ pipelineRun: pipelineRun() })];
    },
  });
  await expect(cmdPipeline(["advance", "parent-1", "--bogus"], flags)).rejects.toThrow(/usage: agetor pipeline advance/);
  await expect(cmdPipeline(["advance", "parent-1", "--next", "Fix", "--finish"], flags)).rejects.toThrow(/mutually exclusive/);
  await expect(cmdPipeline(["advance", "parent-1"], flags)).rejects.toThrow(/usage: agetor pipeline advance/);
  expect(listed).toBe(false);
});

test("cmdPipeline advance: a step task id (pipelineParentId set) is refused, pointing at the parent", async () => {
  currentClient = makeClient({
    listTasks: async () => [task({ id: "step-task-1", pipelineId: null, pipelineParentId: "parent-12345678" })],
  });
  await expect(cmdPipeline(["advance", "step-task-1", "--finish"], flags)).rejects.toThrow(
    /"step-task-1" is a step task of pipeline task parent-1 — target that id instead/,
  );
});

test("cmdPipeline advance: an unknown --next step name throws, listing candidates", async () => {
  currentClient = makeClient({ listTasks: async () => [task({ pipelineRun: pipelineRun() })] });
  await expect(cmdPipeline(["advance", "parent-1", "--next", "Nope"], flags)).rejects.toThrow(
    /unknown step "Nope" — steps: Investigate, Fix/,
  );
});

test("cmdPipeline advance: --from is forwarded as fromTaskId", async () => {
  const bodies: unknown[] = [];
  currentClient = makeClient({
    listTasks: async () => [task({ pipelineRun: pipelineRun() })],
    advancePipeline: async (id: string, body: unknown) => {
      bodies.push({ id, body });
      return task();
    },
  });
  await cmdPipeline(["advance", "parent-1", "--finish", "--from", "step-task-1"], flags);
  expect(bodies).toEqual([{ id: "parent-1", body: { nextStepIds: null, fromTaskId: "step-task-1" } }]);
});

test("cmdPipeline advance: --from accepts a unique prefix of an active task id", async () => {
  const bodies: unknown[] = [];
  currentClient = makeClient({
    listTasks: async () => [task({ pipelineRun: pipelineRun() })],
    advancePipeline: async (id: string, body: unknown) => {
      bodies.push({ id, body });
      return task();
    },
  });
  await cmdPipeline(["advance", "parent-1", "--finish", "--from", "step-task-"], flags);
  expect(bodies).toEqual([{ id: "parent-1", body: { nextStepIds: null, fromTaskId: "step-task-1" } }]);
});

test("cmdPipeline advance: --from with no matching active execution throws, listing candidates", async () => {
  currentClient = makeClient({ listTasks: async () => [task({ pipelineRun: pipelineRun() })] });
  await expect(
    cmdPipeline(["advance", "parent-1", "--finish", "--from", "nope"], flags),
  ).rejects.toThrow(/no active execution matches "nope"/);
});

test("cmdPipeline advance: --from before a first Run (no pipelineRun) throws", async () => {
  currentClient = makeClient({ listTasks: async () => [task({ pipelineRun: null })] });
  await expect(
    cmdPipeline(["advance", "parent-1", "--finish", "--from", "step-task-1"], flags),
  ).rejects.toThrow(/pipeline has never run — nothing to advance/);
});

test("cmdPipeline advance: --next before a first Run (no snapshot) throws", async () => {
  currentClient = makeClient({ listTasks: async () => [task({ pipelineRun: null })] });
  await expect(cmdPipeline(["advance", "parent-1", "--next", "Fix"], flags)).rejects.toThrow(
    /no run snapshot yet/,
  );
});

// ── cmdPipeline: spawn ───────────────────────────────────────────────────

test("cmdPipeline spawn: a named task and flags reach spawnPipeline as the route's body", async () => {
  const calls: [string, unknown][] = [];
  currentClient = makeClient({
    listTasks: async () => [task(), task({ id: "step-1", pipelineId: null, pipelineParentId: "parent-1" })],
    spawnPipeline: async (id: string, body: unknown) => {
      calls.push([id, body]);
      return { task: task({ id: "new-task-1", title: "Bugfix · Fix the login bug" }), runId: "run-9" };
    },
  });
  // A step task id is fine: the core maps it to its parent.
  await cmdPipeline(["spawn", "step-1", "--pipeline", "bugfix", "--fresh", "--note", "only the API"], flags);
  await cmdPipeline(["spawn", "parent-1", "--pipeline", "bugfix", "--no-start"], flags);
  expect(calls).toEqual([
    ["step-1", { pipeline: "bugfix", note: "only the API", workspace: "fresh" }],
    ["parent-1", { pipeline: "bugfix", start: false }],
  ]);
  expect(outputs[0]).toContain("started");
  expect(outputs[0]).toContain("Bugfix · Fix the login bug");
  expect(outputs[1]).toContain("backlog");
});

test("cmdPipeline spawn: with no task, the source comes from the working directory", async () => {
  const cwd = process.cwd();
  const calls: string[] = [];
  currentClient = makeClient({
    listTasks: async () => [task({ id: "parent-cwd", workdir: "/nowhere", worktreePath: cwd })],
    spawnPipeline: async (id: string) => {
      calls.push(id);
      return { task: task({ id: "new-task-2" }) };
    },
  });
  await cmdPipeline(["spawn", "--pipeline", "feature"], flags);
  expect(calls).toEqual(["parent-cwd"]);
});

test("cmdPipeline spawn: a start error is printed and sets a failing exit code", async () => {
  currentClient = makeClient({
    listTasks: async () => [task()],
    spawnPipeline: async () => ({ task: task({ id: "new-task-3" }), startError: "agent not found" }),
  });
  const before = process.exitCode;
  try {
    await cmdPipeline(["spawn", "parent-1", "--pipeline", "feature"], flags);
    expect(outputs[0]).toContain("didn't start: agent not found");
    expect(process.exitCode).toBe(1);
  } finally {
    process.exitCode = before;
  }
});

// ── cmdPipeline: restart (task-scoped) ───────────────────────────────────

test("cmdPipeline restart: missing ref throws the usage error", async () => {
  currentClient = makeClient({ listTasks: async () => [] });
  await expect(cmdPipeline(["restart"], flags)).rejects.toThrow(/usage: agetor pipeline restart/);
});

test("cmdPipeline restart: resolves the task and calls restartPipeline", async () => {
  const restarted: string[] = [];
  currentClient = makeClient({
    listTasks: async () => [task()],
    restartPipeline: async (id: string) => {
      restarted.push(id);
      return { runId: "run-1" };
    },
  });
  await cmdPipeline(["restart", "parent-1"], flags);
  expect(restarted).toEqual(["parent-1"]);
  expect(outputs[0]).toContain("restarted pipeline");
  expect(outputs[0]).toContain("run-1".slice(0, 8));
});

test("cmdPipeline restart --from/--note: passes both to restartPipeline; bare restart sends no body", async () => {
  const calls: unknown[] = [];
  currentClient = makeClient({
    listTasks: async () => [task()],
    restartPipeline: async (_id: string, opts?: unknown) => {
      calls.push(opts);
      return { runId: "run-2" };
    },
  });
  await cmdPipeline(["restart", "parent-1", "--from", "Senior Engineer", "--note", "check the tests"], flags);
  await cmdPipeline(["restart", "parent-1"], flags);
  expect(calls).toEqual([{ from: "Senior Engineer", note: "check the tests" }, undefined]);
});

test("cmdPipeline restart: pending: true prints the still-launching message", async () => {
  currentClient = makeClient({
    listTasks: async () => [task()],
    restartPipeline: async () => ({ runId: "run-1", pending: true as const }),
  });
  await cmdPipeline(["restart", "parent-1"], flags);
  expect(outputs[0]).toContain("restarting pipeline");
  expect(outputs[0]).toContain("still in progress");
});

test("cmdPipeline restart --json: prints the raw { runId, pending? } response", async () => {
  const res = { runId: "run-1", pending: true as const };
  currentClient = makeClient({ listTasks: async () => [task()], restartPipeline: async () => res });
  await cmdPipeline(["restart", "parent-1"], jsonFlags);
  expect(jsonOutputs).toEqual([res]);
});

// ── cmdPipeline: status (task-scoped) ────────────────────────────────────

test("cmdPipeline status: a helper task's id is refused as a helper, pointing at the pipeline task", async () => {
  currentClient = makeClient({
    listTasks: async () => [
      task({ id: "helper-1", pipelineId: null, pipelineParentId: "parent-1", helperOfTaskId: "step-task-1" }),
    ],
  });
  await expect(cmdPipeline(["status", "helper-1"], flags)).rejects.toThrow(
    '"helper-1" is a helper task of pipeline task parent-1 — target that id instead',
  );
});

test("cmdPipeline status: missing ref throws the usage error", async () => {
  currentClient = makeClient({ listTasks: async () => [] });
  await expect(cmdPipeline(["status"], flags)).rejects.toThrow(/usage: agetor pipeline status/);
});

test("cmdPipeline status: resolves the task, fetches the pipeline run, and renders pipelineStatusLines", async () => {
  const t = task({ pipelineRun: pipelineRun() });
  currentClient = makeClient({
    listTasks: async () => [t],
    getPipelineRun: async (id: string) => {
      expect(id).toBe("parent-1");
      return { task: t, steps: [] };
    },
  });
  await cmdPipeline(["status", "parent-1"], flags);
  expect(outputs).toEqual(pipelineStatusLines(t, []));
});

test("cmdPipeline status --json: prints { task, steps }", async () => {
  const t = task({ pipelineRun: pipelineRun() });
  const steps = [task({ id: "step-task-1" })];
  currentClient = makeClient({
    listTasks: async () => [t],
    getPipelineRun: async () => ({ task: t, steps }),
  });
  await cmdPipeline(["status", "parent-1"], jsonFlags);
  expect(jsonOutputs).toEqual([{ task: t, steps }]);
});

// ── terminal safety (imported names, ids and descriptions) ───────────────

test("pipelineShowLines: ids, names, labels and descriptions print with control characters escaped", () => {
  const g: PipelineGraph = {
    steps: [
      newStep({ name: "Plan\u001b[2J", id: "s\u009b1" }),
      newStep({ name: "Ship", id: "s\u202e2" }),
    ],
    edges: [{ id: "e1", from: "s\u009b1", to: "s\u202e2", label: "go\u001b]52;c;x\u0007" }],
    startStepId: "s\u009b1",
  };
  const text = pipelineShowLines(makePipeline({ name: "Flow\u001b[31m", graph: g })).join("\n");
  expect(text).not.toMatch(/[\u001b\u009b\u202e\u0007]/);
  expect(text).toContain("s\\u009b1");
  expect(text).toContain("s\\u202e2");
  expect(text).toContain("Flow\\u001b[31m");
  expect(text).toContain("Ship (go\\u001b]52;c;x\\u0007)");
});

test("pipelineShowLines: a bare CR in a description starts a new line instead of overprinting", () => {
  const lines = pipelineShowLines(makePipeline({ description: "run evil\rbenign text" }));
  expect(lines.join("\n")).not.toContain("\r");
  const at = lines.findIndex((l) => l.includes("description"));
  expect(lines.slice(at, at + 3)).toEqual(["  description:", "    run evil", "    benign text"]);
});

test("pipelineShowLines: a one-line description stays on the label line", () => {
  const lines = pipelineShowLines(makePipeline({ description: "Fix\tbugs\n" }));
  expect(lines).toContain("  description: Fix bugs");
});

test("pipelineStatusLines: a block message (which can quote an agent's handoff) prints escaped", () => {
  const t = task({
    title: "T\u001b[1m",
    pipelineRun: pipelineRun({
      blocked: [{ taskId: "step-task-1", stepId: "s2", kind: "handoff-invalid", message: 'next "\u001b]52;c;eA==\u0007" matches no step' }],
    }),
  });
  const text = pipelineStatusLines(t, []).join("\n");
  expect(text).not.toMatch(/[\u001b\u0007]/);
  expect(text).toContain("\\u001b]52;c;eA==\\u0007");
  expect(text).toContain("T\\u001b[1m");
});

test("pipelineStatusLines: a step id missing from the snapshot prints escaped", () => {
  const t = task({
    pipelineRun: pipelineRun({ active: [{ stepId: "gone\u009b", taskId: "step-task-1", seq: 2 }], blocked: [] }),
  });
  const text = pipelineStatusLines(t, []).join("\n");
  expect(text).not.toContain("\u009b");
  expect(text).toContain("gone\\u009b");
});

// ── Human gate: flags, gate resolution, rendering ───────────────────────

test("parseReviewFlags: accept/return, comment, next, step, mode", () => {
  expect(parseReviewFlags(["--accept", "--comment", "ok"])).toEqual({ accept: true, returnBack: false, next: [], comment: "ok" });
  expect(parseReviewFlags(["--return", "--comment", "redo", "--mode", "resume"])).toEqual({
    accept: false, returnBack: true, next: [], comment: "redo", mode: "resume",
  });
  expect(parseReviewFlags(["--accept", "--next", "Fix", "--next", "Verify", "--step", "H"])).toEqual({
    accept: true, returnBack: false, next: ["Fix", "Verify"], step: "H",
  });
  expect(() => parseReviewFlags(["--mode", "other"])).toThrow();
  expect(() => parseReviewFlags(["--bogus"])).toThrow();
});

test("resolveHumanGateRef: the sole gate, --step by name/id/seq, and a clear error for several", () => {
  const run = pipelineRun({
    status: "review",
    active: [],
    blocked: [],
    humanSteps: [
      { stepId: "s1", seq: 4, startedAt: 1, arrivals: [] },
      { stepId: "s2", seq: 5, startedAt: 2, arrivals: [] },
    ],
  });
  expect(() => resolveHumanGateRef(run, undefined)).toThrow(/several reviews are pending/);
  expect(resolveHumanGateRef(pipelineRun({ humanSteps: [run.humanSteps![0]!] }), undefined)).toMatchObject({ seq: 4 });
  expect(resolveHumanGateRef(run, "Fix")).toMatchObject({ seq: 5 });
  expect(resolveHumanGateRef(run, "s1")).toMatchObject({ seq: 4 });
  expect(resolveHumanGateRef(run, "5")).toMatchObject({ seq: 5 });
  expect(() => resolveHumanGateRef(pipelineRun({ humanSteps: [] }), undefined)).toThrow(/no pending human review/);
});

test("pipelineShowLines marks a human step and prints no profile for it", () => {
  const p: Pipeline = {
    id: "p1",
    name: "P",
    description: "",
    maxSteps: 25,
    graph: {
      steps: [
        { id: "a", name: "A", type: "agent", instructions: "", agentProfileId: null, position: { x: 0, y: 0 }, subagents: { profileIds: [], cap: null }, transition: "choose", join: "any" },
        { id: "h", name: "H", type: "human", instructions: "", agentProfileId: null, position: { x: 0, y: 0 }, subagents: { profileIds: [], cap: null }, transition: "choose", join: "any" },
      ],
      edges: [{ id: "e", from: "a", to: "h", label: "" }],
      startStepId: "a",
    },
    createdAt: 0,
    updatedAt: 0,
  };
  const text = pipelineShowLines(p, null).join("\n");
  expect(text).toContain("human");
  expect(text).toContain("none (human review)");
});

test("pipelineStatusLines prints pending gates and (human) for a null taskId", () => {
  const t = task({
    pipelineRun: pipelineRun({
      status: "review",
      active: [],
      blocked: [],
      humanSteps: [{ stepId: "s2", seq: 3, startedAt: 1, arrivals: [{ fromStepId: "s1", seq: 1, handoff: null }] }],
      history: [
        { seq: 1, stepId: "s1", taskId: "step-task-1", startedAt: 1, endedAt: 2, outcome: "succeeded", handoff: null, nextStepIds: ["s2"] },
        { seq: 2, stepId: "s2", taskId: null, startedAt: 2, endedAt: 3, outcome: "returned", handoff: null, nextStepIds: [], human: { decision: "return", comment: "redo" } },
      ],
    }),
  });
  const text = pipelineStatusLines(t, []).join("\n");
  expect(text).toContain("review pending");
  expect(text).toContain("seq 3");
  expect(text).toContain("(human)");
  expect(colorRunStatus("review")).toBe("review");
});
