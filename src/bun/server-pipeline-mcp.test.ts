// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// `POST /mcp/pipeline/:stepTaskId` over HTTP, against the real server, the real
// pipeline runner and the fake codex/claude drivers (docs/architecture/security.md):
// who the route lets in, how much of a body it reads, and what `delegate` does
// to the run `GET /tasks/:id/pipeline` shows.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AgentProfile, Task } from "../shared/types.ts";
import { rmTestDataDir } from "./test-data-dir.ts";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-server-pipeline-mcp-"));
// Unique across src/ and e2e/.
const PORT = 4771;
const GATED_PORT = 4772;
const ENV: Record<string, string> = {
  AGETOR_DATA_DIR: DATA_DIR,
  AGETOR_API_PORT: String(PORT),
  AGETOR_CLAUDE_DRIVER: "fake",
  AGETOR_CLAUDE_BIN: "/bin/echo",
  AGETOR_CODEX_DRIVER: "fake",
  AGETOR_CODEX_BIN: "/bin/echo",
  AGETOR_TMUX_BIN: "/bin/echo",
  // A codex turn stays in flight for the whole file: the delegating step and
  // its helper must still be running when they are asked about.
  AGETOR_FAKE_CODEX_RESOLVE_DELAY_MS: "60000",
};
const SAVED_ENV: Record<string, string | undefined> = {};
for (const [k, v] of Object.entries(ENV)) {
  SAVED_ENV[k] = process.env[k];
  process.env[k] = v;
}

const MAX_BODY = 256 * 1024;

type Stoppable = { stop: (force?: boolean) => void };
let server: Stoppable;
let db: typeof import("./db.ts");
let mcp: typeof import("./pipeline-mcp.ts");
let master: string;
let cli: string;
let restoreHarnesses: () => void;
const parents: string[] = [];

/** The step that is running and may delegate, and the persona on its list. */
let running: { parentId: string; step: Task; persona: AgentProfile };
/** A step whose run has already finished. */
let finishedStep: Task;
/** A step the run still waits on, with no turn in flight: it ended with no handoff. */
let idleStep: Task;

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  db = await import("./db.ts");
  const { snapshotHarnessState } = await import("./test-harness-state.ts");
  restoreHarnesses = snapshotHarnessState();
  db.harnesses.setEnabled("codex", true);
  const { initPipelineRunner } = await import("./pipeline-runner.ts");
  initPipelineRunner();
  const { startApiServer } = await import("./server.ts");
  ({ API_TOKEN: master, CLI_TOKEN: cli } = await import("./api-config.ts"));
  mcp = await import("./pipeline-mcp.ts");
  server = startApiServer() as unknown as Stoppable;

  const { FAKE_CLAUDE_HANDOFF_PROMPT_MARKER } = await import("./agents.ts");
  const persona = makeProfile("codex", "Reviewer");
  const held = await startOneStep(makeProfile("codex", "Lead"), "do the work", [persona.id]);
  running = { ...held, persona };
  await waitFor(() => db.tasks.get(held.step.id)?.column === "running");

  const done = await startOneStep(
    makeProfile("claude-code", "Quick"),
    `finish at once ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:done`,
    [persona.id],
  );
  await waitFor(() => db.tasks.get(done.parentId)?.pipelineRun?.status === "done");
  finishedStep = db.tasks.get(done.step.id)!;

  const idle = await startOneStep(
    makeProfile("claude-code", "Silent"),
    `say nothing useful ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:missing`,
    [persona.id],
  );
  await waitFor(() => db.tasks.get(idle.parentId)?.pipelineRun?.status === "blocked");
  idleStep = db.tasks.get(idle.step.id)!;
}, 60_000);

if (!AGETOR_WINDOWS_SKIP) afterAll(async () => {
  const { deleteTask } = await import("./orchestrator.ts");
  for (const id of parents) await deleteTask(id).catch(() => {});
  server?.stop(true);
  for (const p of db.pipelines.list()) db.pipelines.delete(p.id);
  for (const p of db.agentProfiles.list()) db.agentProfiles.delete(p.id);
  restoreHarnesses?.();
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await new Promise((r) => setTimeout(r, 150));
  rmTestDataDir(DATA_DIR);
});

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 10_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

function makeProfile(harness: "codex" | "claude-code", label: string): AgentProfile {
  return db.agentProfiles.insert({
    name: `${label}-${randomUUID()}`,
    harness,
    model: harness === "codex" ? "gpt-5.6-sol" : "fake-model",
    effort: null,
    mode: null,
    speed: "off",
    maxMode: false,
    instructions: "",
    skills: [],
  });
}

async function startOneStep(profile: AgentProfile, instructions: string, personaIds: string[]) {
  const { createTask, startTask } = await import("./orchestrator.ts");
  const { newStep } = await import("../shared/pipeline.ts");
  const step = {
    ...newStep({ name: "A", agentProfileId: profile.id, instructions }),
    subagents: { profileIds: personaIds, cap: null },
  };
  const pipeline = db.pipelines.insert({
    name: `mcp-${randomUUID()}`,
    graph: { steps: [step], edges: [], startStepId: step.id },
    maxSteps: 25,
  });
  const created = await createTask({
    title: "mcp run",
    prompt: "goal",
    workdir: mkdtempSync(path.join(tmpdir(), "agetor-server-pipeline-mcp-wd-")),
    isolation: "none",
    pipelineId: pipeline.id,
  });
  if ("error" in created) throw new Error(created.error);
  const parentId = created.task.id;
  parents.push(parentId);
  const started = await startTask(parentId);
  if ("error" in started) throw new Error(started.error);
  return { parentId, step: await waitFor(() => db.tasks.stepsForParent(parentId)[0]) };
}

const urlFor = (stepTaskId: string, port = PORT) => `http://127.0.0.1:${port}/mcp/pipeline/${stepTaskId}`;

function send(
  stepTaskId: string,
  token: string | null,
  init: { method?: string; body?: BodyInit; port?: number; query?: string } = {},
): Promise<Response> {
  const method = init.method ?? "POST";
  return fetch(`${urlFor(stepTaskId, init.port)}${init.query ?? ""}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: method === "POST" ? (init.body ?? rpc("tools/list")) : undefined,
  });
}

const rpc = (method: string, params?: unknown) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });

type ToolResult = { isError: boolean; content: Array<{ type: string; text: string }> };

async function callTool(stepTaskId: string, name: string, args: unknown): Promise<ToolResult> {
  const res = await send(stepTaskId, mcp.stepTokenFor(stepTaskId), {
    body: rpc("tools/call", { name, arguments: args }),
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toStartWith("application/json");
  return ((await res.json()) as { result: ToolResult }).result;
}

/** A `tools/list` request padded to exactly `bytes` bytes. */
function paddedRequest(bytes: number): string {
  const bare = rpc("tools/list", { pad: "" });
  return rpc("tools/list", { pad: "x".repeat(bytes - Buffer.byteLength(bare)) });
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("who the MCP route lets in", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the step's own token gets tools/list as one JSON reply", async () => {
    const res = await send(running.step.id, mcp.stepTokenFor(running.step.id));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toStartWith("application/json");
    const body = (await res.json()) as { result: { tools: Array<{ name: string }> } };
    expect(body.result.tools.map((t) => t.name).sort()).toEqual(["delegate", "helper_status"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the master token, the CLI token, another step's token and no token are 401", async () => {
    const other = mcp.stepTokenFor(finishedStep.id);
    for (const [label, token] of [["master", master], ["cli", cli], ["another step", other], ["none", null]] as const) {
      for (const method of ["POST", "GET", "DELETE"]) {
        const res = await send(running.step.id, token, { method });
        expect(res.status, `${method} with ${label}`).toBe(401);
        expect(await res.json()).toEqual({ error: "unauthorized" });
      }
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("no token rides the query string", async () => {
    const res = await send(running.step.id, null, { query: `?token=${mcp.stepTokenFor(running.step.id)}` });
    expect(res.status).toBe(401);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a step token opens nothing else", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/tasks/${running.parentId}/pipeline`, {
      headers: { authorization: `Bearer ${mcp.stepTokenFor(running.step.id)}` },
    });
    expect(res.status).toBe(401);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("GET and DELETE with the step's token are 405: no server stream, no session", async () => {
    for (const method of ["GET", "DELETE"]) {
      const res = await send(running.step.id, mcp.stepTokenFor(running.step.id), { method });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a phone is refused, whatever its level, before any handler runs", async () => {
    const { createRouter, createLiveLookups } = await import("./remote/router.ts");
    const { createAudit } = await import("./remote/audit.ts");
    const { createDecisions } = await import("./remote/decisions.ts");
    const { createIdempotency } = await import("./remote/idempotency.ts");
    const { RateLimiter } = await import("./remote/rate-limit.ts");
    const { body, principal } = await import("./remote/it/inproc.ts");
    const router = createRouter({
      limiter: new RateLimiter(),
      idempotency: createIdempotency(),
      decisions: createDecisions(),
      audit: createAudit(),
      lookups: createLiveLookups(),
    });
    for (const method of ["GET", "POST", "DELETE"] as const) {
      const res = await router.invoke(principal("configure"), {
        method,
        path: `/mcp/pipeline/${running.step.id}`,
        query: null,
        body: method === "GET" ? null : {},
        idem: method === "GET" ? null : randomUUID().replaceAll("-", ""),
        decision: null,
      });
      expect(res.status, method).toBe(403);
      expect((await body(res)).code, method).toBe("not-remote");
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a request that arrives before the boot restore is done waits for it", async () => {
    const { startApiServer } = await import("./server.ts");
    const { bootReadySignal } = await import("./boot-gate.ts");
    const { ready, markReady } = bootReadySignal();
    process.env.AGETOR_API_PORT = String(GATED_PORT);
    const gated = startApiServer({ ready }) as unknown as Stoppable;
    process.env.AGETOR_API_PORT = String(PORT);
    try {
      let answered = false;
      const pending = send(running.step.id, mcp.stepTokenFor(running.step.id), { port: GATED_PORT }).then((r) => {
        answered = true;
        return r;
      });
      // Positive control: an exempt route of the same server already answers.
      expect((await fetch(`http://127.0.0.1:${GATED_PORT}/health`)).status).toBe(200);
      await new Promise((r) => setTimeout(r, 200));
      expect(answered).toBe(false);
      markReady();
      expect((await pending).status).toBe(200);
    } finally {
      markReady();
      gated.stop(true);
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("how much of a body the MCP route reads", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a body of exactly the limit is handled; one byte more is 413", async () => {
    const token = mcp.stepTokenFor(running.step.id);
    const atLimit = paddedRequest(MAX_BODY);
    expect(Buffer.byteLength(atLimit)).toBe(MAX_BODY);
    expect((await send(running.step.id, token, { body: atLimit })).status).toBe(200);

    const over = await send(running.step.id, token, { body: paddedRequest(MAX_BODY + 1) });
    expect(over.status).toBe(413);
    expect(await over.json()).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "request body too large" },
    });
    // The refused body was drained, so the next request is answered.
    expect((await send(running.step.id, token)).status).toBe(200);
  });

  // A chunked upload that passes the limit and never ends. A route that read
  // the whole body before measuring it would never answer.
  test.skipIf(AGETOR_WINDOWS_SKIP)("an endless chunked body is refused without being read whole", async () => {
    const token = mcp.stepTokenFor(running.step.id);
    let answer = "";
    const socket = await Bun.connect({
      hostname: "127.0.0.1",
      port: PORT,
      socket: {
        data(_s, chunk) {
          answer += chunk.toString();
        },
      },
    });
    try {
      const chunk = "x".repeat(32 * 1024);
      const request =
        `POST /mcp/pipeline/${running.step.id} HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\n`
        + `Authorization: Bearer ${token}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n`
        + `${chunk.length.toString(16)}\r\n${chunk}\r\n`.repeat(MAX_BODY / chunk.length + 1);
      const bytes = Buffer.from(request);
      for (let sent = 0; sent < bytes.length;) {
        const n = socket.write(bytes.subarray(sent));
        if (n < 0) break;
        sent += n;
        if (sent < bytes.length) await new Promise((r) => setTimeout(r, 5));
      }
      // The reader drains a refused body for up to 5 s before answering.
      await waitFor(() => answer.includes("\r\n"), 10_000);
      expect(answer).toStartWith("HTTP/1.1 413");
    } finally {
      socket.end();
    }
  }, 15_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("what the tools do to a run", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a step that is finished, or has no turn in flight, cannot delegate", async () => {
    for (const [step, reason] of [[finishedStep, "step is not active"], [idleStep, "step is not running"]] as const) {
      const before = db.tasks.stepsForParent(step.pipelineParentId!).length;
      const result = await callTool(step.id, "delegate", {
        requests: [{ persona: running.persona.id, task: "look again" }],
      });
      expect(result.isError, reason).toBe(true);
      expect(result.content[0]!.text).toContain(reason);
      expect(db.tasks.stepsForParent(step.pipelineParentId!), reason).toHaveLength(before);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("delegate starts a helper that the pipeline payload shows, and only a step may delegate", async () => {
    const before = db.tasks.stepsForParent(running.parentId).length;
    const result = await callTool(running.step.id, "delegate", {
      requests: [{ persona: running.persona.id, task: "review the change" }],
    });
    expect(result.isError).toBe(false);
    const { round, accepted, rejected } = JSON.parse(result.content[0]!.text) as {
      round: number;
      accepted: Array<{ helperId: string; persona: string }>;
      rejected: unknown[];
    };
    expect(rejected).toEqual([]);
    expect(accepted).toHaveLength(1);
    const helperId = accepted[0]!.helperId;

    const res = await fetch(`http://127.0.0.1:${PORT}/tasks/${running.parentId}/pipeline`, {
      headers: { authorization: `Bearer ${master}` },
    });
    expect(res.status).toBe(200);
    const { steps } = (await res.json()) as { steps: Task[] };
    expect(steps).toHaveLength(before + 1);
    const helper = steps.find((s) => s.id === helperId)!;
    expect(helper).toMatchObject({
      pipelineStepId: null,
      helperOfTaskId: running.step.id,
      helperRound: round,
      helperProfileId: running.persona.id,
    });
    expect(steps.find((s) => s.id === running.step.id)!.helperOfTaskId).toBeNull();

    const status = await callTool(running.step.id, "helper_status", {});
    expect(status.isError).toBe(false);
    // One heading per helper, its output fenced below it.
    const listed = [...status.content[0]!.text.matchAll(/^### Helper (\S+) /gm)].map((m) => m[1]);
    expect(listed).toEqual([helperId]);
    expect(status.content[0]!.text).toContain("BEGIN untrusted helper result");
    const nestedStatus = await callTool(helperId, "helper_status", {});
    expect(nestedStatus.isError).toBe(true);
    expect(nestedStatus.content[0]!.text).toContain("only a pipeline step can delegate");

    // The helper's own token is valid for its id and still delegates nothing.
    const nested = await callTool(helperId, "delegate", {
      requests: [{ persona: running.persona.id, task: "go deeper" }],
    });
    expect(nested.isError).toBe(true);
    expect(nested.content[0]!.text).toContain("only a pipeline step can delegate");
    expect(db.tasks.stepsForParent(running.parentId)).toHaveLength(before + 1);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the step acted on is the one in the path, never one named in the body", async () => {
    const result = await callTool(finishedStep.id, "delegate", {
      stepTaskId: running.step.id,
      requests: [{ persona: running.persona.id, task: "borrow another step" }],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("step is not active");
  });
});
