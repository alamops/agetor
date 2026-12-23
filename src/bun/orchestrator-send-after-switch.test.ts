// POSIX-only test suite (its agents' stub is /bin/echo). Windows runs its
// cross-platform core suites via `bun run test:win`.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentKind, Run } from "../shared/types.ts";
import { rmTestDataDir } from "./test-data-dir.ts";

// A message sent after the task moved to another agent names the last run, and
// that run still belongs to the old agent. It has to go down the NEW agent's
// path, or the new agent's session id is saved as the old one's and the
// message after it starts from nothing.

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-send-after-switch-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;

const KINDS = ["claude-code", "codex", "copilot", "gemini", "opencode"] as const satisfies readonly AgentKind[];
const ENV = [
  ...KINDS.map((k) => [`AGETOR_${k === "claude-code" ? "CLAUDE" : k.toUpperCase()}_DRIVER`, "fake"] as const),
  ["AGETOR_CLAUDE_BIN", "/bin/echo"],
  ["AGETOR_CODEX_BIN", "/bin/echo"],
  ["AGETOR_GEMINI_BIN", "/bin/echo"],
] as const;
const previous = new Map(ENV.map(([key]) => [key, process.env[key]]));

let restoreHarnesses: () => void = () => {};

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  for (const [key, value] of ENV) process.env[key] = value;
  const { harnesses } = await import("./db.ts");
  restoreHarnesses = (await import("./test-harness-state.ts")).snapshotHarnessState();
  harnesses.setEnabled("codex", true); // off until its CLI is found
});

if (!AGETOR_WINDOWS_SKIP) afterAll(async () => {
  restoreHarnesses();
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await new Promise((r) => setTimeout(r, 150));
  rmTestDataDir(DATA_DIR);
});

const SESSION: Record<(typeof KINDS)[number], keyof Run> = {
  "claude-code": "claudeSessionId", codex: "codexSessionId", copilot: "copilotSessionId", gemini: "geminiSessionId", opencode: "opencodeSessionId",
};

async function lastSettled(taskId: string): Promise<Run> {
  const { runs } = await import("./db.ts");
  const end = Date.now() + 10_000;
  for (;;) {
    const [last] = runs.listForTask(taskId);
    if (last && last.status !== "running") return last;
    if (Date.now() > end) throw new Error("the turn did not end");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("a message after the task moved to another agent", () => {
  test("goes to the new agent and keeps its session, move after move", async () => {
    const { createTask, deleteTask, reconcileTaskSession, sendInput, startTask } = await import("./orchestrator.ts");
    const { tasks } = await import("./db.ts");
    const created = await createTask({ title: "moving", prompt: "hello", agent: "claude-code", workdir: DATA_DIR, isolation: "none", model: "fake-model", effort: "low" });
    if ("error" in created) throw new Error(created.error);
    const id = created.task.id;
    try {
      const started = await startTask(id);
      if ("error" in started) throw new Error(started.error);
      await lastSettled(id);
      for (const agent of [...KINDS.slice(1), KINDS[0]]) {
        const before = tasks.get(id)!;
        tasks.update(id, { agent, model: "fake-model", effort: "low" });
        await reconcileTaskSession(id, before, tasks.get(id)!, { picksReset: true });

        const sent = await sendInput((await lastSettled(id)).id, "carry on");
        expect({ agent, sent }).toMatchObject({ agent, sent: { delivered: true } });
        const first = await lastSettled(id);
        expect({ agent: first.agent, status: first.status }).toEqual({ agent, status: "succeeded" });
        if (agent === "claude-code") continue; // the stand-in for Claude records no session id
        const session = first[SESSION[agent]];
        expect({ agent, session }).toEqual({ agent, session: expect.any(String) });
        for (const other of KINDS) if (other !== agent) expect({ agent, other, id: first[SESSION[other]] ?? null }).toEqual({ agent, other, id: null });

        await sendInput(first.id, "and again");
        const second = await lastSettled(id);
        expect(second.id).not.toBe(first.id);
        expect({ agent, session: second[SESSION[agent]] }).toEqual({ agent, session });
      }
    } finally {
      await deleteTask(id).catch(() => {});
    }
  }, 60_000);

  // The switch lands at every point of a send in turn: a little later each time.
  test("a switch in the middle of a send never saves the new agent's session as the old one's", async () => {
    const { createTask, deleteTask, sendInput, startTask } = await import("./orchestrator.ts");
    const { runs, tasks } = await import("./db.ts");
    const created = await createTask({ title: "racing", prompt: "hello", agent: "codex", workdir: DATA_DIR, isolation: "none", model: "fake-model", effort: "low" });
    if ("error" in created) throw new Error(created.error);
    const id = created.task.id;
    let refused = 0;
    try {
      const started = await startTask(id);
      if ("error" in started) throw new Error(started.error);
      for (let steps = 0; steps < 40; steps += 1) {
        for (const onlyKind of [undefined, "codex"] as const) {
          tasks.update(id, { agent: "codex" });
          const last = await lastSettled(id);
          const sending = sendInput(last.id, "carry on", { onlyKind });
          for (let i = 0; i < steps; i += 1) await Promise.resolve();
          tasks.update(id, { agent: "gemini" });
          const sent = await sending;
          const now = await lastSettled(id);
          if (!sent.delivered) {
            refused += 1;
            expect(sent.reason).toContain("moved to another agent");
            expect(now.id).toBe(last.id);
          } else if (onlyKind) {
            expect({ steps, agent: now.agent }).toEqual({ steps, agent: onlyKind });
          }
        }
      }
      expect(refused).toBeGreaterThan(0);
      for (const run of runs.listForTask(id)) {
        for (const kind of KINDS) if (kind !== run.agent) expect({ agent: run.agent, kind, id: run[SESSION[kind]] ?? null }).toEqual({ agent: run.agent, kind, id: null });
      }
    } finally {
      await deleteTask(id).catch(() => {});
    }
  }, 60_000);

  // Claude's messages wait in the task's queue, so a switch sends them to the new agent. `back`: it then returns to Claude.
  for (const back of [false, true]) {
    test(`a switch while a message is in Claude's queue starts it on the agent the task is on${back ? ", also after a second switch" : ""}`, async () => {
      const { createTask, deleteTask, sendInput, startTask } = await import("./orchestrator.ts");
      const { queuedInputs, runs, tasks } = await import("./db.ts");
      const created = await createTask({ title: "queue race", prompt: "hello", agent: "claude-code", workdir: DATA_DIR, isolation: "none", model: "fake-model", effort: "low" });
      if ("error" in created) throw new Error(created.error);
      const id = created.task.id;
      const agents = new Set<string>();
      try {
        const started = await startTask(id);
        if ("error" in started) throw new Error(started.error);
        for (let steps = 0; steps < 120; steps += 1) {
          tasks.update(id, { agent: "claude-code" });
          const last = await lastSettled(id);
          const sending = sendInput(last.id, "carry on");
          for (let i = 0; i < steps; i += 1) await Promise.resolve();
          tasks.update(id, { agent: "gemini" });
          if (back) {
            for (let i = 0; i < 8; i += 1) await Promise.resolve();
            tasks.update(id, { agent: "claude-code" });
          }
          const sent = await sending;
          const end = Date.now() + 2_000;
          while (queuedInputs.list(id).some((m) => m.state === "queued")) {
            if (Date.now() > end) throw new Error(`the message still waits (switch at ${steps})`);
            await Bun.sleep(1);
          }
          const now = await lastSettled(id);
          if (sent.delivered) expect({ steps, started: now.id !== last.id }).toEqual({ steps, started: true });
          agents.add(now.agent);
        }
        if (!back) expect([...agents].sort()).toEqual(["claude-code", "gemini"]);
        for (const run of runs.listForTask(id)) {
          for (const kind of KINDS) if (kind !== run.agent) expect({ agent: run.agent, kind, id: run[SESSION[kind]] ?? null }).toEqual({ agent: run.agent, kind, id: null });
        }
      } finally {
        await deleteTask(id).catch(() => {});
      }
    }, 60_000);
  }

  test("a message meant for one kind of agent does not wait behind a running turn", async () => {
    const { createTask, deleteTask, sendInput, startTask } = await import("./orchestrator.ts");
    const { queuedInputs, runs } = await import("./db.ts");
    const created = await createTask({ title: "busy", prompt: "hello", agent: "codex", workdir: DATA_DIR, isolation: "none", model: "fake-model", effort: "low" });
    if ("error" in created) throw new Error(created.error);
    const id = created.task.id;
    try {
      const started = await startTask(id);
      if ("error" in started) throw new Error(started.error);
      expect(runs.get(started.runId)?.status).toBe("running");
      expect(await sendInput(started.runId, "the answer", { onlyKind: "codex" })).toMatchObject({ delivered: false, busy: true });
      expect(queuedInputs.list(id).some((m) => m.raw === "the answer")).toBe(false);
      await lastSettled(id);
      expect(runs.listForTask(id)).toHaveLength(1);
    } finally {
      await deleteTask(id).catch(() => {});
    }
  }, 60_000);

  test("a message meant for one kind of agent is refused once the task has left it", async () => {
    const { createTask, deleteTask, sendInput, startTask } = await import("./orchestrator.ts");
    const { tasks } = await import("./db.ts");
    const created = await createTask({ title: "bound", prompt: "hello", agent: "codex", workdir: DATA_DIR, isolation: "none", model: "fake-model", effort: "low" });
    if ("error" in created) throw new Error(created.error);
    const id = created.task.id;
    try {
      const started = await startTask(id);
      if ("error" in started) throw new Error(started.error);
      const last = await lastSettled(id);
      tasks.update(id, { agent: "gemini" });
      expect(await sendInput(last.id, "the answer", { onlyKind: "codex" })).toMatchObject({ delivered: false });
      expect((await lastSettled(id)).id).toBe(last.id);
      tasks.update(id, { agent: "codex" });
      expect(await sendInput(last.id, "the answer", { onlyKind: "codex" })).toMatchObject({ delivered: true });
      expect((await lastSettled(id)).agent).toBe("codex");
    } finally {
      await deleteTask(id).catch(() => {});
    }
  }, 60_000);
});
