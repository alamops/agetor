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
  await import("./db.ts");
  restoreHarnesses = (await import("./test-harness-state.ts")).snapshotHarnessState();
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
      await startTask(id);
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
});
