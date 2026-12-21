// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AGENT_OPTIONS, defaultModeForHarness, type Harness } from "../../shared/types.ts";
import { AUTONOMY, effectiveMode, runsWithoutAsking } from "./autonomy.ts";
import { createLiveContentSources } from "./content-hash.ts";

// Top level, before anything imports `db.ts` (the live content sources import it lazily).
const DATA = mkdtempSync(path.join(tmpdir(), "agetor-autonomy-"));
process.env.AGETOR_DATA_DIR = DATA;

type Row = Pick<Harness, "kind" | "home" | "env">;
const GOOGLE: Row = { kind: "antigravity", home: null, env: {} };
const API_KEY: Row = { kind: "antigravity", home: "/tmp/agy-key-home", env: { GEMINI_API_KEY: "k-test" } };
const ENTERPRISE: Row = { kind: "antigravity", home: "/tmp/agy-ent-home", env: { AGY_ADC_AUTH: "true" } };

describe.skipIf(AGETOR_WINDOWS_SKIP)("which tasks run without asking", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("every mode of every harness in AGENT_OPTIONS has an explicit entry (no mode falls through to the fail-closed default)", () => {
    for (const [kind, opt] of Object.entries(AGENT_OPTIONS)) {
      const table = AUTONOMY[kind];
      expect(table, `no autonomy table for ${kind}`).toBeDefined();
      for (const m of (opt as { modes: Array<{ id: string }> }).modes) {
        expect(Object.prototype.hasOwnProperty.call(table!, m.id), `${kind}/${m.id} is not pinned`).toBe(true);
      }
    }
    // and the table names no mode AGENT_OPTIONS lacks
    for (const [kind, table] of Object.entries(AUTONOMY)) {
      const ids = new Set(((AGENT_OPTIONS as Record<string, { modes: Array<{ id: string }> }>)[kind]?.modes ?? []).map((m) => m.id));
      for (const id of Object.keys(table)) expect(ids.has(id), `${kind}/${id} is pinned but unknown`).toBe(true);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the pinned values", () => {
    const yes = [["claude-code", "auto"], ["claude-code", "bypass"], ["claude-code", "acceptEdits"], ["codex", "auto"], ["cursor", "auto"], ["gemini", "auto"], ["fx", "yolo"], ["fx", "auto"], ["antigravity", "auto"], ["antigravity", "ask"], ["antigravity", "yolo"], ["opencode", "auto"], ["copilot", "auto"], ["rovo", "ask"]];
    const no = [["claude-code", "plan"], ["claude-code", "ask"], ["codex", "ask"], ["cursor", "plan"], ["cursor", "ask"], ["gemini", "ask"], ["fx", "ask"], ["antigravity", "plan"], ["antigravity", "askAll"], ["opencode", "ask"], ["opencode", "plan"], ["copilot", "plan"], ["copilot", "ask"]];
    for (const [agent, mode] of yes) expect(runsWithoutAsking({ agent: agent!, mode }), `${agent}/${mode}`).toBe(true);
    for (const [agent, mode] of no) expect(runsWithoutAsking({ agent: agent!, mode }), `${agent}/${mode}`).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a task with no mode uses its harness's default: fx is yolo (without asking), claude-code is auto", () => {
    expect(effectiveMode({ agent: "fx", mode: null })).toBe("yolo");
    expect(effectiveMode({ agent: "claude-code", mode: undefined })).toBe("auto");
    expect(runsWithoutAsking({ agent: "fx", mode: null })).toBe(true);
    expect(runsWithoutAsking({ agent: "rovo", mode: null })).toBe(true);
    expect(runsWithoutAsking({ agent: "codex", mode: null })).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("with the harness row, an unset antigravity mode is the default of its sign-in class; a stored mode wins; other kinds keep their kind default", () => {
    const task = { agent: "antigravity", mode: null };
    expect(effectiveMode(task, GOOGLE)).toBe("auto");
    expect(effectiveMode(task, API_KEY)).toBe("yolo");
    expect(effectiveMode(task, ENTERPRISE)).toBe("yolo");
    expect(effectiveMode({ agent: "antigravity", mode: "plan" }, API_KEY)).toBe("plan");
    expect(effectiveMode({ agent: "fx", mode: null }, { kind: "fx", home: null, env: {} })).toBe("yolo");
    expect(effectiveMode({ agent: "codex", mode: null }, null)).toBe("auto");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("every mode on every sign-in class: a stored mode is kept and judged as itself; an unset one is the class default", () => {
    // Whether agy acts before asking a person, per mode (harness-antigravity.md).
    const ACTS = { ask: true, askAll: false, plan: false, auto: true, yolo: true } as const;
    const classes = [["google-account", GOOGLE, "auto"], ["api-key", API_KEY, "yolo"], ["enterprise", ENTERPRISE, "yolo"]] as const;
    for (const [cls, h, unset] of classes) {
      for (const mode of ["ask", "askAll", "plan", "auto", "yolo", null] as const) {
        const shown = effectiveMode({ agent: "antigravity", mode }, h);
        const acts: boolean | undefined = shown === null ? undefined : AUTONOMY.antigravity?.[shown];
        expect({ cls, mode, shown, acts }).toEqual({ cls, mode, shown: mode ?? unset, acts: ACTS[mode ?? unset] });
        if (mode) expect({ cls, mode, acts: runsWithoutAsking({ agent: "antigravity", mode }) }).toEqual({ cls, mode, acts: ACTS[mode] });
      }
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the unlock verdict needs no harness row: on every sign-in class the default runs without asking, as the kind-only read says", () => {
    // The router decides the unlock window from the kind and the stored mode alone.
    for (const h of [GOOGLE, API_KEY, ENTERPRISE]) {
      expect(AUTONOMY.antigravity![defaultModeForHarness(h)]).toBe(true);
    }
    expect(runsWithoutAsking({ agent: "antigravity", mode: null })).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an id that is no kind has no default mode, even when it spells a prototype key", () => {
    expect(effectiveMode({ agent: "deleted-account", mode: null })).toBeNull();
    expect(effectiveMode({ agent: "constructor", mode: null })).toBeNull();
    expect(runsWithoutAsking({ agent: "constructor", mode: null })).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("FAIL CLOSED: an unknown mode, an unknown harness kind and a prototype key all count as running without asking", () => {
    expect(runsWithoutAsking({ agent: "claude-code", mode: "turbo" })).toBe(true);
    expect(runsWithoutAsking({ agent: "brand-new-harness", mode: "ask" })).toBe(true);
    expect(runsWithoutAsking({ agent: "brand-new-harness", mode: null })).toBe(true);
    expect(runsWithoutAsking({ agent: "constructor", mode: "ask" })).toBe(true);
    expect(runsWithoutAsking({ agent: "claude-code", mode: "constructor" })).toBe(true);
    expect(runsWithoutAsking({ agent: "claude-code", mode: "__proto__" })).toBe(true);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("the mode a phone is shown (the live content sources)", () => {
  let restoreHarnesses: () => void = () => {};

  beforeAll(async () => {
    const { harnesses } = await import("../db.ts");
    const { snapshotHarnessState } = await import("../test-harness-state.ts");
    restoreHarnesses = snapshotHarnessState();
    harnesses.insert({ id: "agy-autonomy-key", kind: "antigravity", label: "Antigravity (key)", home: path.join(DATA, "key-home"), env: { GEMINI_API_KEY: "k-test" } });
  });

  afterAll(async () => {
    const { db } = await import("../db.ts");
    db.run(`DELETE FROM harnesses WHERE id = 'agy-autonomy-key'`);
    restoreHarnesses();
    const { rmTestDataDir } = await import("../test-data-dir.ts");
    rmTestDataDir(DATA);
  });

  /** The mode on the content of a permission card of a task that sits on `agent` with `mode`. */
  async function shownMode(agent: string, mode: string | null = null): Promise<string | null> {
    const { createTask } = await import("../orchestrator.ts");
    const { db, tasks } = await import("../db.ts");
    const { registerFxPermission, answerFxPermission, listPendingForTask } = await import("../interactions.ts");
    const created = await createTask({ title: `on ${agent}`, prompt: "p", agent: "claude-code", workdir: DATA, isolation: "none" });
    if ("error" in created) throw new Error(created.error);
    const id = created.task.id;
    try {
      // As a harness switch (or a deleted account) leaves the row.
      tasks.update(id, { agent, mode });
      const card = registerFxPermission({ taskId: id, runId: "r1", toolCall: { toolCallId: "c1", title: "Run" }, options: [], mode: "askAll", harness: "antigravity" });
      const content = await createLiveContentSources().fxPermission(id, card.id);
      answerFxPermission(card.id, { cancelled: true });
      expect(listPendingForTask(id)).toHaveLength(0);
      expect(content).not.toBeNull();
      return content!.mode;
    } finally {
      db.run(`DELETE FROM tasks WHERE id = ?`, [id]);
    }
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("an unset mode resolves through the task's harness row, so a key account shows Full access and the Google account its own default", async () => {
    expect(await shownMode("agy-autonomy-key")).toBe("yolo");
    expect(await shownMode("antigravity")).toBe("auto");
    expect(await shownMode("agy-autonomy-key", "askAll")).toBe("askAll");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a task whose harness is gone shows no guessed mode, and keeps a stored one", async () => {
    expect(await shownMode("agy-removed-account")).toBeNull();
    expect(await shownMode("agy-removed-account", "plan")).toBe("plan");
    expect(runsWithoutAsking({ agent: "agy-removed-account", mode: null })).toBe(true);
  });
});
