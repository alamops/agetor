// POSIX-only test suite (shell/tmux stubs).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

/* ────────────────────────────────────────────────────────────────────────── *
 * The tmux implementation of `SessionBackend` (`tmuxSessionBackend` in
 * claude-tmux.ts): the thin adapter the transcript tailer talks to. A fake
 * `tmux` script records every call, so each method is checked against the
 * exact tmux command it must issue, and the tailer's death/stall/continuation
 * paths are checked to go through it.
 * ────────────────────────────────────────────────────────────────────────── */

import { test, expect, afterAll } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { SESSION_DIED_STATUS_PREFIX } from "../shared/types.ts";

const root = mkdtempSync(path.join(tmpdir(), "agetor-tmux-backend-"));
process.env.HOME = path.join(root, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
process.env.CODEX_HOME = path.join(root, "codex");
process.env.AGETOR_DATA_DIR = path.join(root, "data");
for (const d of [process.env.HOME, process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME, process.env.AGETOR_DATA_DIR]) {
  mkdirSync(d, { recursive: true });
}

const { __forTest, tmuxSessionBackend } = await import("./claude-tmux.ts");
const { DETACHED_BACKEND } = await import("./claude-session-tailer.ts");
const { rmTestDataDir } = await import("./test-data-dir.ts");

afterAll(() => {
  // `bun test` runs every file in one process on one db.ts singleton, opened in
  // whichever file imported it first: when this file's data dir holds the live
  // sqlite, `rmTestDataDir` keeps it, and so must the rest of the cleanup, or
  // the files after this one lose their database (SQLITE_IOERR_VNODE).
  const dataDir = process.env.AGETOR_DATA_DIR!;
  const removed = rmTestDataDir(dataDir);
  for (const entry of readdirSync(root)) {
    if (!removed && path.join(root, entry) === dataDir) continue;
    rmSync(path.join(root, entry), { recursive: true, force: true });
  }
  if (removed) rmSync(root, { recursive: true, force: true });
});

/** A `tmux` that appends its argv to a log and answers per sub-command from
 *  `answers` (`"<exit>|<stdout>|<stderr>"`), exit 0 and nothing otherwise. */
function fakeTmux(answers: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(root, "faketmux-"));
  const bin = path.join(dir, "tmux");
  const log = path.join(dir, "calls.log");
  const cases = Object.entries(answers).map(([cmd, spec]) => {
    const [code, out, err] = spec.split("|");
    return `  ${cmd}) printf '%b' ${JSON.stringify(out ?? "")}; printf '%s' ${JSON.stringify(err ?? "")} >&2; exit ${code ?? 0};;`;
  }).join("\n");
  writeFileSync(bin, `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
# Skip the socket arguments agetor puts first.
while [ "$1" = "-L" ] || [ "$1" = "-S" ]; do shift 2; done
case "$1" in
${cases}
  *) exit 0;;
esac
`);
  chmodSync(bin, 0o755);
  const prev = process.env.AGETOR_TMUX_BIN;
  process.env.AGETOR_TMUX_BIN = bin;
  return {
    calls: () => { try { return readFileSync(log, "utf8").split("\n").filter(Boolean); } catch { return []; } },
    restore: () => {
      if (prev === undefined) delete process.env.AGETOR_TMUX_BIN;
      else process.env.AGETOR_TMUX_BIN = prev;
    },
  };
}

function install() {
  const dir = mkdtempSync(path.join(root, "s-"));
  const jsonlPath = path.join(dir, `${randomUUID()}.jsonl`);
  writeFileSync(jsonlPath, "");
  const taskId = randomUUID();
  const state = __forTest.installSession(taskId, jsonlPath);
  return { taskId, jsonlPath, state };
}

test.skipIf(AGETOR_WINDOWS_SKIP)("a tmux session state carries the tmux backend, named for its session", () => {
  const { taskId, state } = install();
  try {
    expect(state.backend.kind).toBe("tmux");
    expect(state.backend.describe()).toBe(`tmux session agetor-test-${taskId}`);
    // The driver hooks the tailer calls: scraper start/stop and the continuation agent.
    expect(typeof state.driver.onAttach).toBe("function");
    expect(typeof state.driver.stopTimers).toBe("function");
    expect(typeof state.driver.agentFor).toBe("function");
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("liveness: has-session on the exact name decides alive / gone / unreachable", async () => {
  const { taskId, state } = install();
  try {
    let t = fakeTmux({ "has-session": "0||" });
    expect(await state.backend.liveness()).toBe("alive");
    expect(t.calls().some((c) => c.includes("has-session -t =" + state.sessionName))).toBe(true);
    t.restore();

    t = fakeTmux({ "has-session": `1||can't find session: ${state.sessionName}` });
    expect(await state.backend.liveness()).toBe("gone");
    t.restore();

    // An answer that is not an unambiguous death is not one.
    t = fakeTmux({ "has-session": "1||resource temporarily unavailable" });
    expect(await state.backend.liveness()).toBe("unreachable");
    t.restore();
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("agentPid: the pane pid of this session, null for another session or a bad pid", async () => {
  const { taskId, state } = install();
  try {
    let t = fakeTmux({ "list-panes": `0|other\t111\n${state.sessionName}\t4242\n|` });
    expect(await state.backend.agentPid()).toBe(4242);
    t.restore();
    t = fakeTmux({ "list-panes": "0|other\t111\n|" });
    expect(await state.backend.agentPid()).toBeNull();
    t.restore();
    t = fakeTmux({ "list-panes": `0|${state.sessionName}\t\n|` });
    expect(await state.backend.agentPid()).toBeNull();
    t.restore();
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("interrupt: sends Ctrl+C to the session's pane and stamps the keystroke clock", async () => {
  const { taskId, state } = install();
  const t = fakeTmux();
  try {
    state.lastKeystrokeAt = 0;
    await state.backend.interrupt();
    expect(t.calls().some((c) => c.endsWith(`send-keys -t ${state.sessionName} C-c`))).toBe(true);
    expect(state.lastKeystrokeAt).toBeGreaterThan(Date.now() - 5_000);
  } finally {
    t.restore();
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("close: kills exactly this session by its exact name", async () => {
  const { taskId, state } = install();
  const t = fakeTmux();
  try {
    await state.backend.close();
    const kills = t.calls().filter((c) => /kill-session/.test(c));
    expect(kills.length).toBe(1);
    expect(kills[0]!.endsWith(`kill-session -t =${state.sessionName}`)).toBe(true);
  } finally {
    t.restore();
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("stallHint: names the tmux session and carries the last pane lines, secrets masked", () => {
  const { taskId, state } = install();
  try {
    state.scrapeLastPaneText = "line one\nline two";
    const hint = state.backend.stallHint!();
    expect(hint).toContain(`tmux attach -t ${state.sessionName}`);
    expect(hint).toContain("last screen:\nline one\nline two");
    state.scrapeLastPaneText = null;
    expect(state.backend.stallHint!()).not.toContain("last screen");
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("death through the tailer: the sentinel names the tmux session", async () => {
  const { taskId, state } = install();
  try {
    const out: Array<{ stream: string; data: string }> = [];
    const done = __forTest.pushTurnSlot(state, (stream: string, data: string) => { out.push({ stream, data }); });
    __forTest.signalSessionDeath(state);
    expect(await done).toBe(0);
    const died = out.find((c) => c.stream === "status" && c.data.startsWith(SESSION_DIED_STATUS_PREFIX));
    expect(died?.data).toContain(`tmux session ${state.sessionName}`);
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a continuation agent built by the driver interrupts through the tmux backend", async () => {
  const { taskId, state } = install();
  const t = fakeTmux();
  try {
    const agent = state.driver.agentFor!(Promise.resolve(0));
    expect(agent).toBeTruthy();
    agent!.kill();
    const deadline = Date.now() + 2_000;
    while (!t.calls().some((c) => c.endsWith(`send-keys -t ${state.sessionName} C-c`)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(t.calls().some((c) => c.endsWith(`send-keys -t ${state.sessionName} C-c`))).toBe(true);
  } finally {
    t.restore();
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("the tmux backend adapter is a function of the state alone", async () => {
  const { taskId, state } = install();
  try {
    const b = tmuxSessionBackend(state);
    expect(b.kind).toBe("tmux");
    expect(b.describe()).toBe(state.backend.describe());
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test("the detached backend has nothing to interrupt or close and never claims the agent is alive or gone", async () => {
  expect(DETACHED_BACKEND.kind).toBe("detached");
  expect(await DETACHED_BACKEND.liveness()).toBe("unreachable");
  expect(await DETACHED_BACKEND.agentPid()).toBeNull();
  await DETACHED_BACKEND.interrupt();
  await DETACHED_BACKEND.close();
});
