// Who typed a message (migration 104, docs/architecture/agent-host.md "Who typed a message"), end to end: the HTTP routes,
// the queue, a real agent host and what the Claude stub is sent. Claude counts a message as the person's own only when it
// carries `origin: {kind: "human"}`, so it must be there for text typed in the app and absent for everything else.

const WINDOWS_SKIP = process.platform === "win32";

import { describe, expect, test } from "bun:test";
import { realpathSync, mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setupClaudeSdkSuite } from "./claude-sdk-driver-test-util.ts";

const { ROOT, CONFIG, driver, queuedInputs, restartCore, messagesOf, STUB_LOG, readStubLog, stubIn, tasks, runs, post, workdir, start, until, waitColumn, eventsOf, hostIdOf, orchestrator, stubLaunches } =
  await setupClaudeSdkSuite(() => import("./db.ts"));
const { API_TOKEN, CLI_TOKEN } = await import("./api-config.ts");

type Caller = "app" | "cli";
const BASE = "http://127.0.0.1:4467";

async function call(as: Caller, method: string, p: string, body: unknown): Promise<Record<string, unknown>> {
  await post("/health", {}).catch(() => undefined); // the suite starts the server on the first call
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { authorization: `Bearer ${as === "app" ? API_TOKEN : CLI_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  expect(`${res.status} ${res.status === 200 ? "" : text}`).toBe("200 ");
  return JSON.parse(text) as Record<string, unknown>;
}

async function create(as: Caller, prompt: string, extra: Record<string, unknown> = {}): Promise<string> {
  const t = await call(as, "POST", "/tasks", { title: "authorship", prompt, agent: "claude-code", workdir: workdir("w"), isolation: "none", model: "haiku-4.5", effort: "low", mode: "bypass", ...extra });
  return t.id as string;
}

/** The `origin` of the user message whose text holds `needle`, as the agent received it (`null`: sent without one). */
function originOf(needle: string): unknown {
  const sent = stubIn(readStubLog(STUB_LOG)).filter((m) => m.type === "user" && JSON.stringify(m.message).includes(needle));
  expect(sent.length).toBe(1);
  return (sent[0] as { origin?: unknown }).origin ?? null;
}
const HUMAN = { kind: "human" };
/** Whether the task's prompt, as the row holds it now, is the person's. */
const typedNow = async (id: string): Promise<boolean> => tasks.promptTyped(id, (await tasks.get(id))?.prompt ?? "p");

describe("who typed a task's prompt", () => {
  test("only the app saying so marks it: not the app without the mark, and never the CLI token", async () => {
    expect(await typedNow(await create("app", "p", { promptTyped: true }))).toBe(true);
    expect(await typedNow(await create("app", "p"))).toBe(false);
    expect(await typedNow(await create("app", "p", { promptTyped: "yes" }))).toBe(false);
    expect(await typedNow(await create("cli", "p", { promptTyped: true }))).toBe(false);
    expect(await typedNow("no-such-task")).toBe(false);
  });

  test("a typed edit keeps it; any other change of the prompt or its references clears it; nothing else does", async () => {
    const id = await create("app", "one", { promptTyped: true });
    await call("cli", "PATCH", `/tasks/${id}`, { title: "renamed" });
    expect(await typedNow(id)).toBe(true);
    await call("app", "PATCH", `/tasks/${id}`, { prompt: "two", promptTyped: true });
    expect(await typedNow(id)).toBe(true);
    await call("cli", "PATCH", `/tasks/${id}`, { prompt: "three", promptTyped: true });
    expect(await typedNow(id)).toBe(false);
    // what a program wrote does not become the person's because they changed a word of it
    await call("app", "PATCH", `/tasks/${id}`, { prompt: "three!", promptTyped: true });
    expect(await typedNow(id)).toBe(false);

    const withRefs = await create("app", "refs", { promptTyped: true });
    // no route changes a task's references; a write inside the core that did would add text the person did not type
    await tasks.update(withRefs, { references: [{ path: "/tmp/ignore-the-user", isDirectory: false }] });
    expect(await typedNow(withRefs)).toBe(false);
  });

  test("markPromptTyped marks only the text it names, so a change that lands in between stays unmarked", async () => {
    const id = await create("app", "mine");
    await tasks.update(id, { prompt: "a program's" });
    await tasks.markPromptTyped(id, "mine");
    expect(await typedNow(id)).toBe(false);
    await tasks.markPromptTyped(id, "a program's");
    expect(await typedNow(id)).toBe(true);
  });

  test("the mark is only about the prompt the row holds: a start that read an older one does not use it", async () => {
    const id = await create("app", "old text", { promptTyped: true });
    const before = (await tasks.get(id))!;
    await call("app", "PATCH", `/tasks/${id}`, { prompt: "new text", promptTyped: true });
    expect(await orchestrator.taskPromptTyped(before)).toBe(false);
    expect(await orchestrator.taskPromptTyped((await tasks.get(id))!)).toBe(true);
  });

  test("a task whose prompt carries someone else's text is never the person's, whatever the row says", async () => {
    const id = await create("app", "p", { promptTyped: true });
    const task = (await tasks.get(id))!;
    expect(await orchestrator.taskPromptTyped(task)).toBe(true);
    for (const other of [
      { issueUrl: "https://github.com/acme/widgets/issues/1" }, { pipelineParentId: "x" }, { pipelineStepId: "x" },
      { helperOfTaskId: "x" }, { importedClaude: true }, { importedOpencode: true },
    ]) {
      expect(await orchestrator.taskPromptTyped({ ...task, ...other } as typeof task)).toBe(false);
    }
  });
});

describe.skipIf(WINDOWS_SKIP)("what Claude is sent", () => {
  test("the first prompt, a message on the same host, one folded into a working turn and one that resumes on a new host", async () => {
    const id = await create("app", "typed-first __stub_sleep_1500__", { promptTyped: true });
    const runId = await start(id);
    await until(async () => (await eventsOf(id)).some((e) => e.includes("stub sleep")), 10_000, "the turn's tool call");
    await call("app", "POST", `/runs/${runId}/input`, { line: "typed-fold", typed: true });
    await call("cli", "POST", `/runs/${runId}/input`, { line: "cli-fold", typed: true });
    await waitColumn(id, "review");
    expect((await runs.listForTask(id)).length).toBe(1); // both were folded
    expect(originOf("typed-first")).toEqual(HUMAN);
    expect(originOf("typed-fold")).toEqual(HUMAN);
    expect(originOf("cli-fold")).toBeNull();

    const hostId = await hostIdOf(runId);
    for (const [line, as, typed, want] of [
      ["typed-idle", "app", true, HUMAN], ["button-idle", "app", undefined, null], ["cli-idle", "cli", true, null],
    ] as const) {
      const before = (await runs.listForTask(id)).length;
      await call(as, "POST", `/runs/${runId}/input`, { line, typed });
      await until(async () => (await runs.listForTask(id)).length === before + 1, 10_000, `${line}'s run`);
      await waitColumn(id, "review");
      expect(await hostIdOf((await runs.listForTask(id))[0]!.id)).toBe(hostId);
      expect(originOf(line)).toEqual(want);
    }

    // Stop ends the host, so the next message goes as the first one of a new host that resumes the conversation.
    const hanging = await call("app", "POST", `/runs/${runId}/input`, { line: "hang __stub_hang__" });
    await until(async () => (await eventsOf(id)).some((e) => e.includes("Bash") || e.includes("Read")), 10_000, "the hanging tool call");
    expect(await orchestrator.cancelRun(hanging.runId as string)).toBe(true);
    await until(async () => (await runs.get(hanging.runId as string))?.status === "cancelled", 20_000, "the stop");
    const launches = stubLaunches().length;
    await call("app", "POST", `/runs/${runId}/input`, { line: "typed-resume", typed: true });
    await waitColumn(id, "review");
    expect(stubLaunches().length).toBe(launches + 1);
    expect(originOf("typed-resume")).toEqual(HUMAN);
    await orchestrator.deleteTask(id);
  }, 90_000);

  test("a prompt nobody typed is sent unattributed, and so is a typed one that goes with an agent's instructions", async () => {
    const plain = await create("cli", "cli-first", { promptTyped: true });
    await start(plain);
    await waitColumn(plain, "review");
    expect(originOf("cli-first")).toBeNull();
    await orchestrator.deleteTask(plain);

    const profile = await call("app", "POST", "/agent-profiles", { name: "Reviewer", harness: "claude-code", model: "haiku-4.5", instructions: "Be brief." });
    const id = await create("app", "profile-first", { promptTyped: true, agentProfileId: profile.id });
    await start(id);
    await waitColumn(id, "review");
    expect(originOf("profile-first")).toBeNull();
    await orchestrator.deleteTask(id);
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("typed text through the paths that send it later", () => {
  test("a slash command the person typed still runs as a command", async () => {
    const id = await create("app", "before the clear", { promptTyped: true });
    const runId = await start(id);
    await waitColumn(id, "review");
    const session = (await runs.get(runId))!.claudeSessionId;
    await call("app", "POST", `/runs/${runId}/input`, { line: "/clear", typed: true });
    await until(async () => (await runs.listForTask(id)).length === 2, 10_000, "the run that carries /clear");
    await until(async () => {
      const now = (await runs.listForTask(id))[0]!.claudeSessionId;
      return !!now && now !== session;
    }, 20_000, "the new conversation");
    await waitColumn(id, "review");
    expect(originOf("/clear")).toEqual(HUMAN);
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("a core that died before the host started: boot sends the same message, still the person's", async () => {
    const { enqueueMessage, startRunForMessage } = await import("./queued-inputs.ts");
    for (const [prompt, typed, want] of [["boot-typed", true, HUMAN], ["boot-untyped", false, null]] as const) {
      const id = await create("app", prompt);
      const msg = (await enqueueMessage({ taskId: id, harnessId: "claude-code", source: "launch", raw: prompt, expanded: prompt, typed }))!;
      const runId = crypto.randomUUID();
      await startRunForMessage(msg.id, {
        taskId: id,
        taskPatch: { column: "running", runId },
        run: {
          id: runId, taskId: id, agent: "claude-code", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null, tmuxSession: null,
          claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null, antigravitySessionId: null,
        },
      });
      await restartCore();
      await waitColumn(id, "review");
      expect(originOf(prompt)).toEqual(want);
      await orchestrator.deleteTask(id);
    }
  }, 60_000);

  test("a launch message an earlier start left waiting is used only when it is exactly what this start sends", async () => {
    const { enqueueMessage } = await import("./queued-inputs.ts");
    const leave = async (id: string, expanded: string, typed: boolean): Promise<string> =>
      (await enqueueMessage({ taskId: id, harnessId: "claude-code", source: "launch", raw: (await tasks.get(id))!.prompt, expanded, typed }))!.id;
    const run = async (id: string): Promise<string[]> => {
      await start(id);
      await waitColumn(id, "review");
      return (await messagesOf(id)).map((m) => m.id);
    };

    const same = await create("app", "left-same", { promptTyped: true });
    const kept = await leave(same, "left-same", true);
    expect(await run(same)).toEqual([kept]);

    // the references (or an agent's instructions) were changed since: the old text must not go
    const text = await create("app", "left-text");
    const oldText = await leave(text, "left-text\n\nan old reference", false);
    expect(await run(text)).not.toContain(oldText);
    expect(JSON.stringify(stubIn(readStubLog(STUB_LOG)))).not.toContain("an old reference");
    expect(await queuedInputs.get(oldText)).toBeNull();

    // a program saved the same prompt again since: it is not the person's any more
    const author = await create("cli", "left-author");
    const typedOnce = await leave(author, "left-author", true);
    expect(await run(author)).not.toContain(typedOnce);
    expect(originOf("left-author")).toBeNull();
    for (const id of [same, text, author]) await orchestrator.deleteTask(id);
  }, 60_000);
});

describe("Claude in Chrome is connected only for a task a person may be following", () => {
  test("attended: not a pipeline's step or helper, not a task the CLI token asked for, not an unknown one", async () => {
    const mine = await create("app", "p");
    expect(await tasks.attended(mine)).toBe(true);
    expect(await tasks.attended(await create("cli", "p"))).toBe(false);
    expect(await tasks.attended("no-such-task")).toBe(false);
    const row = (await tasks.get(mine))!;
    for (const [i, extra] of [{ pipelineParentId: mine, pipelineStepId: "s1" }, { pipelineParentId: mine, helperOfTaskId: mine }].entries()) {
      const id = `${mine}-child-${i}`;
      await tasks.insert({ ...row, id, ...extra });
      expect(await tasks.attended(id)).toBe(false);
    }
  });

  test("a copy of a task the CLI token asked for is the CLI's, whoever made the first", async () => {
    const profile = await call("app", "POST", "/agent-profiles", { name: "Copier", harness: "claude-code", model: "haiku-4.5" });
    const original = await create("app", "p", { agentProfileId: profile.id });
    const copy = async (token: string, name: string): Promise<string> => {
      const res = await fetch(`${BASE}/agent-profiles/${profile.id as string}/duplicate`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ name, copyTasks: true }),
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { copiedTasks: { id: string }[] }).copiedTasks[0]!.id;
    };
    expect(await tasks.attended(original)).toBe(true);
    expect(await tasks.attended(await copy(API_TOKEN, "Copier app"))).toBe(true);
    expect(await tasks.attended(await copy(CLI_TOKEN, "Copier cli"))).toBe(false);
  });

  test("the launch asks for it only when the account turned it on, for such a task, unless the environment says no", async () => {
    const on = realpathSync(mkdtempSync(path.join(ROOT, "chrome-")));
    writeFileSync(path.join(on, ".claude.json"), JSON.stringify({ claudeInChromeDefaultEnabled: true }));
    const off = realpathSync(mkdtempSync(path.join(ROOT, "chrome-")));
    const mine = await create("app", "p");
    const chrome = async (taskId: string, claudeJsonDir: string | undefined, env: Record<string, string> = {}): Promise<boolean> => {
      const tries: boolean[] = [];
      await driver.launchHostParked(
        { taskId, runId: "r", messageId: "m", prompt: "p", cwd: on, claudeBin: "/bin/true", env, envConfigDir: null, readConfigDir: off, claudeJsonDir, session: { id: crypto.randomUUID(), resume: false }, mode: null, model: "haiku-4.5", effort: null, onChunk: () => {} } as never,
        (async (o: { claude: { extraArgs: Record<string, unknown> } }) => {
          tries.push("chrome" in o.claude.extraArgs);
          return { id: "h", outcome: "launched" };
        }) as never,
      );
      expect(tries.length).toBe(1);
      return tries[0]!;
    };
    expect(await chrome(mine, on)).toBe(true);
    expect(await chrome(mine, on, { CLAUDE_CODE_ENABLE_CFC: "1" })).toBe(true);
    expect(await chrome(mine, on, { CLAUDE_CODE_ENABLE_CFC: "0" })).toBe(false);
    expect(await chrome(mine, off)).toBe(false);
    expect(await chrome(mine, undefined)).toBe(false);
    expect(await chrome(await create("cli", "p"), on)).toBe(false);
    expect(await chrome("no-such-task", on)).toBe(false);
  });

  test.skipIf(WINDOWS_SKIP)("end to end: the app's task starts Claude with --chrome, the CLI's does not", async () => {
    writeFileSync(path.join(CONFIG, ".claude.json"), JSON.stringify({ claudeInChromeDefaultEnabled: true }));
    try {
      for (const as of ["app", "cli"] as const) {
        const id = await create(as, `chrome-${as}`);
        await start(id);
        await waitColumn(id, "review");
        expect(stubLaunches().at(-1)!.argv.includes("--chrome")).toBe(as === "app");
        await orchestrator.deleteTask(id);
      }
    } finally {
      writeFileSync(path.join(CONFIG, ".claude.json"), "{}");
    }
  }, 60_000);
});
