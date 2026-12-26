// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// In-process CLI-against-real-server coverage for docs/plans/agent-profiles
// .md §5 TT6's CLI parity ground, run against a REAL `startApiServer()`
// instance (not a spawned daemon process — see the file's own name) so
// `cmdAgentProfile`/`cmdAdd`/`cmdShow` exercise the genuine HTTP round trip
// instead of a hand-rolled fake `AgetorClient` (that's what
// `src/cli/commands/agent-profile.test.ts` and `src/cli/commands/add.test.ts`
// already do — this file complements them, it doesn't replace them).
// `AGETOR_DATA_DIR` and a unique `AGETOR_API_PORT` are set BEFORE any
// `./db.ts`/`./server.ts` import, mirroring
// `src/bun/agent-profiles-endpoint.test.ts`. `getClient` (context.ts) and
// `out`/`printJson`/`isTTY` (output.ts) are mocked exactly like
// `src/cli/commands/add.test.ts` does — see that file's own header comment
// for why (`cmdAdd` et al. obtain both via bare imports, not parameters).
import { test, expect, beforeAll, afterAll, mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgetorClient } from "./api-client.ts";
import type { Flags } from "./context.ts";
import type { AgentProfile, Task } from "../shared/types.ts";
import { rmTestDataDir } from "../bun/test-data-dir.ts";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-cli-agent-profile-daemon-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
// Unique port — disjoint from every src/bun/*.test.ts AGETOR_API_PORT (up to
// 4597 at last check) and from e2e/fixtures.ts's worker range (4600+).
process.env.AGETOR_API_PORT = "5516";
// No task is ever started in this file (see individual test comments), but
// set per the task brief so nothing could accidentally shell out to a real
// claude-code binary if that ever changed.
process.env.AGETOR_CLAUDE_DRIVER = "fake";

const WORKDIR = mkdtempSync(path.join(tmpdir(), "agetor-cli-agent-profile-daemon-workdir-"));

import * as realContext from "./context.ts";
import * as realOutput from "./output.ts";

const realContextSnapshot = { ...realContext };
const realOutputSnapshot = { ...realOutput };

let currentClient: AgetorClient | null = null;
const outputs: string[] = [];
const jsonOutputs: unknown[] = [];

void mock.module("./context.ts", () => ({
  ...realContextSnapshot,
  getClient: async () => {
    if (!currentClient) throw new Error("no client set for this test");
    return currentClient;
  },
}));

void mock.module("./output.ts", () => ({
  ...realOutputSnapshot,
  isTTY: false,
  out: (msg = "") => {
    outputs.push(msg);
  },
  printJson: (data: unknown) => {
    jsonOutputs.push(data);
  },
}));

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  void mock.module("./context.ts", () => realContextSnapshot);
  void mock.module("./output.ts", () => realOutputSnapshot);
});

const { cmdAgentProfile } = await import("./commands/agent-profile.ts");
const { cmdPipeline } = await import("./commands/pipeline.ts");
const { cmdAdd } = await import("./commands/add.ts");
const { cmdShow } = await import("./commands/show.ts");

let server: { stop: () => void };

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  // The CLI authenticates with the CLI token — the only credential the core
  // writes to agetor-core.json — so these suites exercise the route policy as the
  // real `agetor` binary sees it (docs/plans/master-token-agent-read.md TT15b).
  const { startApiServer } = await import("../bun/server.ts");
  const { CLI_TOKEN } = await import("../bun/api-config.ts");
  const { AgetorClient: RealAgetorClient } = await import("./api-client.ts");
  server = startApiServer() as unknown as { stop: () => void };
  currentClient = new RealAgetorClient({ port: 5516, token: CLI_TOKEN });
});

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  server?.stop?.();
  rmTestDataDir(DATA_DIR);
});

function flags(overrides: Partial<Flags> = {}): Flags {
  return { json: false, plain: true, noDaemon: true, ...overrides };
}

function reset(): void {
  outputs.length = 0;
  jsonOutputs.length = 0;
}

const PROFILE_NAME = "Reviewer";
const PROFILE_NAME_V2 = "Reviewer v2";
// A curated claude-code model id (AGENT_OPTIONS["claude-code"].models; not
// the kind's default) — not itself asserted on beyond "it's the id we
// sent", so any curated id would do.
const CURATED_CLAUDE_MODEL = "opus-5";

let createdProfileId = "";
let createdTaskId = "";

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAgentProfile add: creates a profile with harness/model/skill/instructions", async () => {
  reset();
  await cmdAgentProfile(
    [
      "add",
      PROFILE_NAME,
      "--harness",
      "claude-code",
      "--model",
      CURATED_CLAUDE_MODEL,
      "--skill",
      "code-review",
      "--instructions",
      "Be careful.",
    ],
    flags({ json: true }),
  );

  expect(jsonOutputs.length).toBe(1);
  const created = jsonOutputs[0] as AgentProfile;
  expect(created.name).toBe(PROFILE_NAME);
  expect(created.harness).toBe("claude-code");
  expect(created.model).toBe(CURATED_CLAUDE_MODEL);
  expect(created.skills).toEqual(["code-review"]);
  expect(created.instructions).toBe("Be careful.");
  expect(created.taskCount).toBe(0);
  createdProfileId = created.id;
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAgentProfile ls: the table lists the profile's name, and --json reports taskCount 0", async () => {
  reset();
  await cmdAgentProfile(["ls"], flags());
  expect(outputs.length).toBeGreaterThan(0);
  const rendered = outputs.join("\n");
  expect(rendered).toContain(PROFILE_NAME);

  reset();
  await cmdAgentProfile(["ls"], flags({ json: true }));
  expect(jsonOutputs.length).toBe(1);
  const list = jsonOutputs[0] as AgentProfile[];
  const row = list.find((p) => p.id === createdProfileId);
  expect(row).toBeTruthy();
  expect(row!.taskCount).toBe(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAgentProfile show: prints the profile's name/id/instructions", async () => {
  reset();
  await cmdAgentProfile(["show", createdProfileId], flags());
  const rendered = outputs.join("\n");
  expect(rendered).toContain(PROFILE_NAME);
  expect(rendered).toContain(createdProfileId);
  expect(rendered).toContain("Be careful.");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAgentProfile add: a duplicate (case-insensitive) name is rejected", async () => {
  reset();
  await expect(
    cmdAgentProfile(
      ["add", PROFILE_NAME.toLowerCase(), "--harness", "claude-code", "--model", CURATED_CLAUDE_MODEL],
      flags(),
    ),
  ).rejects.toThrow();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAgentProfile edit: renames and appends a skill", async () => {
  reset();
  await cmdAgentProfile(
    ["edit", createdProfileId, "--name", PROFILE_NAME_V2, "--skill", "simplify"],
    flags({ json: true }),
  );
  expect(jsonOutputs.length).toBe(1);
  const updated = jsonOutputs[0] as AgentProfile;
  expect(updated.name).toBe(PROFILE_NAME_V2);
  expect(updated.skills).toEqual(["code-review", "simplify"]);
});

/** Run `fn` with stderr captured, restoring the real writer afterwards. */
async function captureStderr(fn: () => Promise<void>): Promise<string> {
  const real = process.stderr.write.bind(process.stderr);
  let stderr = "";
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    return true;
  }) as typeof process.stderr.write;
  try {
    await fn();
  } finally {
    process.stderr.write = real;
  }
  return stderr;
}

const OPENCODE_SERVER_NOTICE = "--opencode-server is no longer used";

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAgentProfile edit --opencode-server alone: a real ref succeeds with one notice and changes nothing", async () => {
  reset();
  const stderr = await captureStderr(() =>
    cmdAgentProfile(["edit", createdProfileId, "--opencode-server", "standalone"], flags()),
  );
  expect(stderr.split("\n").filter((l) => l.includes(OPENCODE_SERVER_NOTICE)).length).toBe(1);
  expect(outputs).toEqual([]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAgentProfile edit --opencode-server alone: a typo'd ref is still an error, with no notice", async () => {
  reset();
  let thrown: unknown = null;
  const stderr = await captureStderr(async () => {
    try {
      await cmdAgentProfile(["edit", "no-such-profile-ref", "--opencode-server", "standalone"], flags());
    } catch (err) {
      thrown = err;
    }
  });
  expect(thrown).toBeInstanceOf(Error);
  expect(stderr).not.toContain(OPENCODE_SERVER_NOTICE);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd --profile: resolves the profile by name, creates a task carrying agentProfileId, and rejects --profile combined with --model", async () => {
  reset();
  await cmdAdd(
    [
      "--title",
      "task from profile",
      "--prompt",
      "do it",
      "--profile",
      PROFILE_NAME_V2,
      "--workdir",
      WORKDIR,
      "--isolation",
      "none",
    ],
    flags({ json: true }),
  );
  expect(jsonOutputs.length).toBe(1);
  const printed = jsonOutputs[0] as { started: boolean; task: Task };
  expect(printed.started).toBe(false);
  expect(printed.task.agentProfileId).toBe(createdProfileId);
  createdTaskId = printed.task.id;

  reset();
  await expect(
    cmdAdd(
      ["--title", "t", "--prompt", "p", "--profile", PROFILE_NAME_V2, "--model", CURATED_CLAUDE_MODEL],
      flags(),
    ),
  ).rejects.toThrow(/--profile cannot be combined/);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAgentProfile rm: the profile is gone from ls afterward", async () => {
  reset();
  await cmdAgentProfile(["rm", createdProfileId], flags({ json: true }));
  expect(jsonOutputs.length).toBe(1);
  expect((jsonOutputs[0] as { removed: string }).removed).toBe(createdProfileId);

  reset();
  await cmdAgentProfile(["ls"], flags({ json: true }));
  const list = jsonOutputs[0] as AgentProfile[];
  expect(list.find((p) => p.id === createdProfileId)).toBeUndefined();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("agetor show <task>: prints the frozen 'profile:' line with a '(deleted)' suffix now that the live profile is gone", async () => {
  reset();
  await cmdShow([createdTaskId], flags());
  const rendered = outputs.join("\n");
  expect(rendered).toContain("profile:");
  expect(rendered).toContain(PROFILE_NAME_V2);
  expect(rendered).toContain("(deleted)");
  // Pin the vocabulary rename (docs/plans/task-details-agent-row.md D4):
  // the line is `profile: …`, not the pre-rename `agent profile: …`.
  expect(rendered).not.toContain("agent profile:");
});

// ---- profile duplicate ----
let dupSourceId = "";
const DUP_NAME = "Dup Source";

test.skipIf(AGETOR_WINDOWS_SKIP)("duplicate: by name prints 'duplicated profile' + '(copy)', second prints '(copy 2)'", async () => {
  reset();
  await cmdAgentProfile(
    ["add", DUP_NAME, "--harness", "claude-code", "--model", CURATED_CLAUDE_MODEL],
    flags({ json: true }),
  );
  dupSourceId = (jsonOutputs[0] as AgentProfile).id;

  reset();
  await cmdAgentProfile(["duplicate", DUP_NAME], flags());
  expect(outputs.join("\n")).toContain("duplicated profile");
  expect(outputs.join("\n")).toContain(`${DUP_NAME} (copy)`);

  reset();
  await cmdAgentProfile(["duplicate", DUP_NAME], flags());
  expect(outputs.join("\n")).toContain("duplicated profile");
  expect(outputs.join("\n")).toContain(`${DUP_NAME} (copy 2)`);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("duplicate: --name of an existing profile fails and creates nothing", async () => {
  reset();
  await cmdAgentProfile(["ls"], flags({ json: true }));
  const before = (jsonOutputs[0] as AgentProfile[]).length;
  await expect(
    cmdAgentProfile(["duplicate", DUP_NAME, "--name", DUP_NAME.toUpperCase()], flags()),
  ).rejects.toThrow();
  reset();
  await cmdAgentProfile(["ls"], flags({ json: true }));
  expect((jsonOutputs[0] as AgentProfile[]).length).toBe(before);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("duplicate: --json result has profile.name, copiedTasks, taskCopyErrors", async () => {
  reset();
  await cmdAgentProfile(["duplicate", dupSourceId, "--name", "Json Copy"], flags({ json: true }));
  const r = jsonOutputs[0] as { profile: AgentProfile; copiedTasks: unknown[]; taskCopyErrors: unknown[] };
  expect(r.profile.name).toBe("Json Copy");
  expect(Array.isArray(r.copiedTasks)).toBe(true);
  expect(Array.isArray(r.taskCopyErrors)).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("duplicate --with-tasks: copies ordinary bound task to backlog on new profile, skips pipeline steps", async () => {
  reset();
  const addTask = async (title: string): Promise<Task> => {
    reset();
    await cmdAdd(
      ["--title", title, "--prompt", "p", "--profile", DUP_NAME, "--workdir", WORKDIR, "--isolation", "none"],
      flags({ json: true }),
    );
    return (jsonOutputs[0] as { task: Task }).task;
  };
  const ordinary = await addTask("ordinary");
  const step = await addTask("step");
  const { db } = await import("../bun/db.ts");
  db.query("UPDATE tasks SET pipeline_parent_id = ? WHERE id = ?").run("some-parent", step.id);

  reset();
  await cmdAgentProfile(
    ["duplicate", dupSourceId, "--name", "With Tasks", "--with-tasks"],
    flags({ json: true }),
  );
  const r = jsonOutputs[0] as { profile: AgentProfile; copiedTasks: Task[]; taskCopyErrors: unknown[] };
  expect(r.copiedTasks.length).toBe(1);
  expect(r.copiedTasks[0]!.agentProfileId).toBe(r.profile.id);
  expect(r.copiedTasks[0]!.column).toBe("backlog");
  expect(r.copiedTasks[0]!.id).not.toBe(ordinary.id);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("duplicate: field flags like --harness are rejected", async () => {
  await expect(
    cmdAgentProfile(["duplicate", dupSourceId, "--harness", "codex"], flags()),
  ).rejects.toThrow(/does not accept/);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("--purpose: set and cleared on a profile and a pipeline, and shown by both", async () => {
  await cmdAgentProfile(["add", "Fixer", "--harness", "claude-code", "--model", CURATED_CLAUDE_MODEL, "--purpose", "Small bugs.", "--browser", "off"], flags());
  reset();
  await cmdAgentProfile(["show", "Fixer"], flags());
  expect(outputs.join("\n")).toContain("what it's for: Small bugs.");
  expect(outputs.join("\n")).toContain("browser: off");
  await expect(cmdAgentProfile(["edit", "Fixer", "--browser", "no"], flags())).rejects.toThrow("--browser is on or off");
  await cmdAgentProfile(["edit", "Fixer", "--purpose", "", "--browser", "on"], flags({ json: true }));
  expect((jsonOutputs[0] as AgentProfile).purpose).toBe("");
  expect((jsonOutputs[0] as AgentProfile).browserOff).toBeUndefined();

  await currentClient!.createPipeline({
    name: "Ship",
    graph: { steps: [], edges: [], startStepId: null },
  });
  await cmdPipeline(["edit", "Ship", "--purpose", "Risky work.\nNot small fixes."], flags());
  reset();
  await cmdPipeline(["show", "Ship"], flags());
  expect(outputs.join("\n")).toContain("what it's for:\n    Risky work.\n    Not small fixes.");
  await expect(cmdPipeline(["edit", "Ship"], flags())).rejects.toThrow("agetor pipeline edit <ref> --purpose <text>");
  await expect(cmdPipeline(["edit", "Ship", "--name", "x"], flags())).rejects.toThrow("usage");
});
