// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect, mock, afterAll, describe } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ApiError, type AgetorClient, type CreateTaskInput } from "../api-client.ts";
import type { Flags } from "../context.ts";
import type {
  AgentProfile,
  GitHubComment,
  GitHubIssueThreadResult,
  GitHubListItem,
  Harness,
  Pipeline,
  Task,
} from "../../shared/types.ts";
import { newStep } from "../../shared/pipeline.ts";
import { AGENT_OPTIONS, DEFAULT_MODEL, cursorModelSupportsFast, supportedEfforts } from "../../shared/types.ts";
import type { DiscoveredModel } from "../../shared/model-options.ts";
import { buildIssueTaskPrompt, issueTaskTitle, renderIssueThreadMarkdown } from "../../shared/issue-task.ts";

/**
 * `cmdAdd` (in add.ts) obtains its client via `getClient(flags)` from
 * `../context.ts` and prints via `../output.ts` — neither is injectable as a
 * parameter, so (mirroring `src/cli/answer.test.ts`'s precedent) this suite
 * mocks both modules with `mock.module`, snapshots the real exports first so
 * unrelated exports keep working, and dynamically imports `./add.ts` only
 * after the mocks are registered so its internal `import "../context.ts"` /
 * `import "../output.ts"` resolve to the mocked versions. Both mocks are
 * restored in `afterAll` since `mock.module` mutates the shared module
 * registry for the whole `bun test` process.
 */

import * as realContext from "../context.ts";
import * as realOutput from "../output.ts";
import * as realClack from "@clack/prompts";

const realContextSnapshot = { ...realContext };
const realOutputSnapshot = { ...realOutput };
const realClackSnapshot = { ...realClack };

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
  // Force the non-interactive branch regardless of the runner's real tty
  // state, matching every other agetor-launched (headless) invocation.
  // The wizard describe calls `wizard()` directly instead of routing
  // through `cmdAdd` + `chooseAddPath`.
  isTTY: false,
  out: (msg = "") => {
    outputs.push(msg);
  },
  printJson: (data: unknown) => {
    jsonOutputs.push(data);
  },
}));

// `@clack/prompts` drives the interactive `add` wizard. Only the wizard
// tests below use these scripted answers; the rest of this suite goes
// non-interactively. Restored in `afterAll` because `mock.module` mutates the
// shared registry for the whole `bun test` process.
type ClackPromptKind = "text" | "select" | "multiselect" | "confirm";
interface ClackAnswer {
  kind: ClackPromptKind;
  value: unknown;
  message?: string;
  options?: unknown;
}
let clackQueue: ClackAnswer[] = [];
// `initialValue` is the option a select pre-selects (the wizard's seed).
const clackCalls: Array<Pick<ClackAnswer, "kind" | "message" | "options"> & { initialValue?: unknown }> = [];

function takeClack(kind: ClackPromptKind, message: string, options: unknown, initialValue?: unknown): unknown {
  clackCalls.push({ kind, message, options, initialValue });
  const next = clackQueue.shift();
  if (!next || next.kind !== kind) {
    throw new Error(`wizard asked ${kind} (${message}) but the script expected ${next?.kind ?? "nothing"}`);
  }
  return next.value;
}

void mock.module("@clack/prompts", () => ({
  ...realClackSnapshot,
  intro: () => {},
  outro: () => {},
  cancel: () => {},
  // A text prompt's placeholder is recorded as its `options`, so tests can
  // pin what an empty answer falls back to.
  text: async (opts: { message: string; placeholder?: string }) => takeClack("text", opts.message, opts.placeholder),
  select: async (opts: { message: string; options: unknown; initialValue?: unknown }) =>
    takeClack("select", opts.message, opts.options, opts.initialValue),
  multiselect: async (opts: { message: string; options: unknown }) =>
    takeClack("multiselect", opts.message, opts.options),
  confirm: async (opts: { message: string }) => takeClack("confirm", opts.message, undefined),
}));

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  void mock.module("../context.ts", () => realContextSnapshot);
  void mock.module("../output.ts", () => realOutputSnapshot);
  void mock.module("@clack/prompts", () => realClackSnapshot);
});

const {
  parseAdd,
  parseRepoSpec,
  normalizeRepoSelection,
  repositorySetOutcome,
  collapsedRepositoriesNote,
  cmdAdd,
  wizard,
  chooseAddPath,
  resolveInitialModel,
  defaultNonInteractiveMode,
  wizardSpeedChoices,
} = await import("./add.ts");
const addModule = await import("./add.ts");

// ── fixtures ─────────────────────────────────────────────────────────────

function makeItem(overrides: Partial<GitHubListItem> = {}): GitHubListItem {
  return {
    kind: "issues",
    number: 7,
    title: "Widgets crash on startup",
    state: "open",
    draft: false,
    htmlUrl: "https://github.com/acme/widgets/issues/7",
    author: { login: "alice", avatarUrl: null, htmlUrl: null },
    assignees: [],
    milestone: null,
    body: "It crashes every time.",
    labels: [],
    comments: 2,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
    closedAt: null,
    mergedAt: null,
    locked: false,
    sourcePath: null,
    ...overrides,
  };
}

function makeComment(overrides: Partial<GitHubComment> = {}): GitHubComment {
  return {
    id: 1,
    body: "Same here.",
    htmlUrl: "https://github.com/acme/widgets/issues/7#issuecomment-1",
    author: { login: "bob", avatarUrl: null, htmlUrl: null },
    createdAt: "2026-01-01T01:00:00Z",
    updatedAt: "2026-01-01T01:00:00Z",
    ...overrides,
  };
}

function makeThread(overrides: Partial<GitHubIssueThreadResult> = {}): GitHubIssueThreadResult {
  return {
    repo: "acme/widgets",
    item: makeItem(),
    comments: [makeComment(), makeComment({ id: 2, body: "Also seeing this on 2.0." })],
    truncated: false,
    refetchCommand: null,
    ...overrides,
  };
}

/** A fake `AgetorClient` exposing only the methods `cmdAdd`'s `--issue`
 *  path touches, with call recorders for each. Cast through `unknown`
 *  (the same idiom `answer.test.ts` uses) since a full `AgetorClient`
 *  implementation isn't needed for these tests. */
function makeClient(thread: GitHubIssueThreadResult) {
  const getIssueThreadCalls: Array<{ path: string; number: number }> = [];
  const createTaskCalls: CreateTaskInput[] = [];
  const startTaskCalls: string[] = [];
  let nextTaskId = "12345678-abcd-task";
  const client = {
    getIssueThread: async (path: string, number: number) => {
      getIssueThreadCalls.push({ path, number });
      return { ok: true as const, ...thread };
    },
    listCrews: async () => [],
    createTask: async (input: CreateTaskInput) => {
      createTaskCalls.push(input);
      return { id: nextTaskId, title: input.title } as unknown as Task;
    },
    startTask: async (id: string) => {
      startTaskCalls.push(id);
      return { runId: "run-1" };
    },
  } as unknown as AgetorClient;
  return { client, getIssueThreadCalls, createTaskCalls, startTaskCalls, setNextTaskId: (id: string) => (nextTaskId = id) };
}

/** A minimal fake `AgetorClient` for the plain (no `--issue`) non-interactive
 *  `cmdAdd` path — just `createTask`, with a call recorder, matching
 *  `makeClient`'s `createTask` stub exactly but without the issue-thread
 *  machinery those tests don't need. */
/** What a core that understands `repositories` answers for a created task:
 *  the requested entries (a current core always returns the field). Only set
 *  when the input carried a repository set, so single-repository fixtures
 *  keep their exact shape. */
function createdTask(id: string, input: CreateTaskInput, keep?: number): Task {
  const repositories = input.repositories?.slice(0, keep ?? input.repositories.length).map((r) => ({
    path: r.path,
    name: path.basename(r.path),
  }));
  return { id, title: input.title, ...(repositories ? { repositories } : {}) } as unknown as Task;
}

function makePlainClient() {
  const createTaskCalls: CreateTaskInput[] = [];
  const client = {
    listCrews: async () => [],
    createTask: async (input: CreateTaskInput) => {
      createTaskCalls.push(input);
      return createdTask("plain-task-id", input);
    },
  } as unknown as AgetorClient;
  return { client, createTaskCalls };
}

function makeAgentProfile(overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    id: "profile-1",
    name: "Reviewer",
    harness: "codex",
    model: "gpt-6-astra",
    effort: "high",
    mode: "auto",
    speed: "off",
    maxMode: false,
    opencodeServer: "shared",
    instructions: "Be thorough.",
    skills: ["code-review"],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

/** A fake `AgetorClient` for the `--profile` non-interactive `cmdAdd` path —
 *  `listAgentProfiles` (for `matchAgentProfileRef` resolution) plus
 *  `createTask`, both with call recorders. */
function makeProfileClient(profiles: AgentProfile[]) {
  const createTaskCalls: CreateTaskInput[] = [];
  let listAgentProfilesCalls = 0;
  const client = {
    listAgentProfiles: async () => {
      listAgentProfilesCalls++;
      return profiles;
    },
    listCrews: async () => [],
    createTask: async (input: CreateTaskInput) => {
      createTaskCalls.push(input);
      return { id: "profile-task-id", title: input.title } as unknown as Task;
    },
  } as unknown as AgetorClient;
  return {
    client,
    createTaskCalls,
    getListAgentProfilesCalls: () => listAgentProfilesCalls,
  };
}

function makePipeline(overrides: Partial<Pipeline> = {}): Pipeline {
  return {
    id: "pipe-1",
    name: "Bug fix flow",
    description: "",
    graph: { steps: [newStep({ id: "s1", name: "Investigate" })], edges: [], startStepId: "s1" },
    maxSteps: 25,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

/** A fake `AgetorClient` for the `--pipeline` non-interactive `cmdAdd` path —
 *  `listPipelines` (for `matchPipelineRef` resolution) plus `createTask`,
 *  both with call recorders. Mirrors `makeProfileClient`. */
function makePipelineClient(pipelines: Pipeline[]) {
  const createTaskCalls: CreateTaskInput[] = [];
  let listPipelinesCalls = 0;
  const client = {
    listPipelines: async () => {
      listPipelinesCalls++;
      return pipelines;
    },
    listCrews: async () => [],
    createTask: async (input: CreateTaskInput) => {
      createTaskCalls.push(input);
      return { id: "pipeline-task-id", title: input.title } as unknown as Task;
    },
  } as unknown as AgetorClient;
  return {
    client,
    createTaskCalls,
    getListPipelinesCalls: () => listPipelinesCalls,
  };
}

function flags(overrides: Partial<Flags> = {}): Flags {
  return { json: false, plain: true, noDaemon: true, ...overrides };
}

function reset(): void {
  outputs.length = 0;
  jsonOutputs.length = 0;
}

// ── parseAdd ─────────────────────────────────────────────────────────────

test.skipIf(AGETOR_WINDOWS_SKIP)("parseAdd: --issue <url> sets issue", () => {
  const o = parseAdd(["--issue", "https://github.com/o/r/issues/7"]);
  expect(o.issue).toBe("https://github.com/o/r/issues/7");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("parseAdd: --issue combined with --title, --workdir, --start, repeated --ref", () => {
  const o = parseAdd([
    "--issue",
    "https://github.com/o/r/issues/7",
    "--title",
    "Custom title",
    "--workdir",
    "/tmp/acme-widgets",
    "--start",
    "--ref",
    "a",
    "--ref",
    "b",
  ]);
  expect(o.issue).toBe("https://github.com/o/r/issues/7");
  expect(o.title).toBe("Custom title");
  expect(o.workdir).toBe("/tmp/acme-widgets");
  expect(o.start).toBe(true);
  expect(o.refs).toEqual(["a", "b"]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("parseAdd: no --issue leaves issue undefined", () => {
  const o = parseAdd(["--title", "T", "--prompt", "P"]);
  expect(o.issue).toBeUndefined();
});

// ── cmdAdd end-to-end (stubbed client) ──────────────────────────────────

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --issue --workdir --json derives title/prompt/issueUrl/issueSnapshot from the thread", async () => {
  reset();
  const thread = makeThread();
  const { client, getIssueThreadCalls, createTaskCalls, startTaskCalls } = makeClient(thread);
  currentClient = client;
  const dir = "/tmp/acme-widgets";

  await cmdAdd(["--issue", thread.item.htmlUrl, "--workdir", dir], flags({ json: true }));

  expect(getIssueThreadCalls).toEqual([{ path: dir, number: 7 }]);
  expect(createTaskCalls.length).toBe(1);
  const input = createTaskCalls[0]!;
  expect(input.title).toBe(issueTaskTitle(thread.item));
  expect(input.prompt).toBe(buildIssueTaskPrompt({ ...thread, snapshotAttached: true }).prompt);
  expect(input.issueUrl).toBe(thread.item.htmlUrl);
  expect(input.issueSnapshot).toBe(renderIssueThreadMarkdown(thread));
  expect(input.workdir).toBe(dir);
  expect(startTaskCalls).toEqual([]);

  expect(jsonOutputs.length).toBe(1);
  expect((jsonOutputs[0] as { started: boolean }).started).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --issue uses --repo as the match target when --workdir is omitted", async () => {
  // Review nit: the issue thread was always resolved against cwd without
  // --workdir, so `agetor add --issue <url> --repo ~/src/widgets` run from a
  // different checkout failed with "belongs to a different repository".
  reset();
  const thread = makeThread();
  const { client, getIssueThreadCalls, createTaskCalls } = makeClient(thread);
  currentClient = client;
  const repo = "/tmp/agetor-issue-repo";

  await cmdAdd(["--issue", thread.item.htmlUrl, "--repo", repo], flags({ json: true }));

  expect(getIssueThreadCalls).toEqual([{ path: repo, number: 7 }]);
  expect(createTaskCalls).toHaveLength(1);
  // One repository is an ordinary task: sent as its workdir, not as a
  // one-entry `repositories` set (review S14).
  expect(createTaskCalls[0]!.repositories).toBeUndefined();
  expect(createTaskCalls[0]!.workdir).toBe(repo);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --issue with several --repo entries tries each until one matches", async () => {
  reset();
  const thread = makeThread();
  const other = makeThread({ item: makeItem({ htmlUrl: "https://github.com/someone-else/other/issues/7" }) });
  const getIssueThreadCalls: Array<{ path: string; number: number }> = [];
  const createTaskCalls: CreateTaskInput[] = [];
  currentClient = {
    getIssueThread: async (dir: string, number: number) => {
      getIssueThreadCalls.push({ path: dir, number });
      return { ok: true as const, ...(dir === "/tmp/b-repo" ? thread : other) };
    },
    listCrews: async () => [],
    createTask: async (input: CreateTaskInput) => {
      createTaskCalls.push(input);
      return createdTask("multi-issue", input);
    },
  } as unknown as AgetorClient;

  await cmdAdd(
    ["--issue", thread.item.htmlUrl, "--repo", "/tmp/a-repo", "--repo", "/tmp/b-repo"],
    flags({ json: true }),
  );

  expect(getIssueThreadCalls.map((c) => c.path)).toEqual(["/tmp/a-repo", "/tmp/b-repo"]);
  expect(createTaskCalls).toHaveLength(1);
  expect(createTaskCalls[0]!.repositories?.map((r) => r.path)).toEqual(["/tmp/a-repo", "/tmp/b-repo"]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --issue tries the --repo set after an explicit --workdir that doesn't match", async () => {
  // Review R11-S2: an explicit --workdir replaced the --repo candidates
  // entirely, so `--issue <url> --workdir <scratch> --repo <issue repo>`
  // failed even though the issue lives in one of the selected repositories.
  // Since review S16 the --workdir is the first repository of the set.
  reset();
  const thread = makeThread();
  const other = makeThread({ item: makeItem({ htmlUrl: "https://github.com/someone-else/other/issues/7" }) });
  const getIssueThreadCalls: Array<{ path: string; number: number }> = [];
  const createTaskCalls: CreateTaskInput[] = [];
  currentClient = {
    getIssueThread: async (dir: string, number: number) => {
      getIssueThreadCalls.push({ path: dir, number });
      return { ok: true as const, ...(dir === "/tmp/b-repo" ? thread : other) };
    },
    listCrews: async () => [],
    createTask: async (input: CreateTaskInput) => {
      createTaskCalls.push(input);
      return createdTask("workdir-and-repo", input);
    },
  } as unknown as AgetorClient;

  await cmdAdd(
    [
      "--issue",
      thread.item.htmlUrl,
      "--workdir",
      "/tmp/elsewhere",
      "--repo",
      "/tmp/a-repo",
      "--repo",
      "/tmp/b-repo",
    ],
    flags({ json: true }),
  );

  expect(getIssueThreadCalls.map((c) => c.path)).toEqual([
    "/tmp/elsewhere",
    "/tmp/a-repo",
    "/tmp/b-repo",
  ]);
  expect(createTaskCalls).toHaveLength(1);
  // --workdir is the first repository, so nothing the user typed is dropped.
  expect(createTaskCalls[0]!.workdir).toBe("/tmp/elsewhere");
  expect(createTaskCalls[0]!.repositories?.map((r) => r.path)).toEqual([
    "/tmp/elsewhere",
    "/tmp/a-repo",
    "/tmp/b-repo",
  ]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --issue --workdir --start --json also starts the created task", async () => {
  reset();
  const thread = makeThread();
  const { client, createTaskCalls, startTaskCalls, setNextTaskId } = makeClient(thread);
  setNextTaskId("started-task-id");
  currentClient = client;
  const dir = "/tmp/acme-widgets";

  await cmdAdd(["--issue", thread.item.htmlUrl, "--workdir", dir, "--start"], flags({ json: true }));

  expect(createTaskCalls.length).toBe(1);
  // `--start` matches the app's "Run task": created directly in "ready".
  expect(createTaskCalls[0]!.column).toBe("ready");
  expect(startTaskCalls).toEqual(["started-task-id"]);

  expect(jsonOutputs.length).toBe(1);
  const printed = jsonOutputs[0] as { started: boolean; task: { id: string } };
  expect(printed.started).toBe(true);
  expect(printed.task.id).toBe("started-task-id");
});

// L-CLI9: a `--start` whose start call fails (a pipeline step profile gone,
// a logged-out harness, …) must not be swallowed into a bare `started: false`.
test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd --start: a failed start prints '! start failed: <reason>' in plain mode and still reports the created task", async () => {
  reset();
  const thread = makeThread();
  const { client } = makeClient(thread);
  (client as unknown as { startTask: (id: string) => Promise<never> }).startTask = async () => {
    throw new Error("pipeline graph is invalid: step \"Fix\" has no agent profile");
  };
  currentClient = client;

  await cmdAdd(["--issue", thread.item.htmlUrl, "--workdir", "/tmp/acme-widgets", "--start"], flags());

  const rendered = outputs.join("\n");
  expect(rendered).toContain("✓ created");
  expect(rendered).not.toContain("▸ started");
  expect(rendered).toContain('! start failed: pipeline graph is invalid: step "Fix" has no agent profile');
  expect(rendered).toContain("start it: agetor start");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd --start --json: a failed start folds 'start failed: <reason>' into warnings with started: false", async () => {
  reset();
  const thread = makeThread();
  const { client } = makeClient(thread);
  (client as unknown as { startTask: (id: string) => Promise<never> }).startTask = async () => {
    throw new Error("fx isn't logged in — run fx login");
  };
  currentClient = client;

  await cmdAdd(["--issue", thread.item.htmlUrl, "--workdir", "/tmp/acme-widgets", "--start"], flags({ json: true }));

  const printed = jsonOutputs[0] as { started: boolean; warnings?: string[] };
  expect(printed.started).toBe(false);
  expect(printed.warnings).toContain("start failed: fx isn't logged in — run fx login");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --issue plus explicit --title/--prompt keeps them, but still attaches issueUrl/issueSnapshot", async () => {
  reset();
  const thread = makeThread();
  const { client, createTaskCalls } = makeClient(thread);
  currentClient = client;
  const dir = "/tmp/acme-widgets";

  await cmdAdd(
    [
      "--issue",
      thread.item.htmlUrl,
      "--workdir",
      dir,
      "--title",
      "My own title",
      "--prompt",
      "My own prompt text",
    ],
    flags({ json: true }),
  );

  expect(createTaskCalls.length).toBe(1);
  const input = createTaskCalls[0]!;
  expect(input.title).toBe("My own title");
  expect(input.prompt).toBe("My own prompt text");
  expect(input.issueUrl).toBe(thread.item.htmlUrl);
  expect(input.issueSnapshot).toBe(renderIssueThreadMarkdown(thread));
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --issue with an unparseable URL throws mentioning --issue, never calling getIssueThread", async () => {
  reset();
  const thread = makeThread();
  const { client, getIssueThreadCalls } = makeClient(thread);
  currentClient = client;

  await expect(
    cmdAdd(["--issue", "not-a-valid-url", "--workdir", "/tmp/acme-widgets"], flags()),
  ).rejects.toThrow(/--issue/);
  expect(getIssueThreadCalls).toEqual([]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --issue whose thread points at a different repo throws, never calling createTask", async () => {
  reset();
  const thread = makeThread({
    item: makeItem({ htmlUrl: "https://github.com/someone-else/other-repo/issues/7" }),
  });
  const { client, createTaskCalls } = makeClient(thread);
  currentClient = client;

  await expect(
    cmdAdd(
      ["--issue", "https://github.com/acme/widgets/issues/7", "--workdir", "/tmp/acme-widgets"],
      flags(),
    ),
  ).rejects.toThrow(/different repository/);
  expect(createTaskCalls).toEqual([]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --issue with no --workdir/--repo names the current directory in the mismatch error", async () => {
  // Round-12 N1: the sole candidate is cwd, but the error named --repo.
  reset();
  const thread = makeThread({
    item: makeItem({ htmlUrl: "https://github.com/someone-else/other-repo/issues/7" }),
  });
  const { client, getIssueThreadCalls } = makeClient(thread);
  currentClient = client;

  await expect(
    cmdAdd(["--issue", "https://github.com/acme/widgets/issues/7"], flags()),
  ).rejects.toThrow(/different repository than the current directory/);
  expect(getIssueThreadCalls).toEqual([{ path: path.resolve(process.cwd()), number: 7 }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: no --issue, no --title, non-TTY throws an error that mentions --issue as an option", async () => {
  reset();
  const thread = makeThread();
  const { client } = makeClient(thread);
  currentClient = client;

  await expect(cmdAdd([], flags())).rejects.toThrow(/--issue/);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: a relative --workdir is resolved before getIssueThread and createTask both see it", async () => {
  reset();
  const thread = makeThread();
  const { client, getIssueThreadCalls, createTaskCalls } = makeClient(thread);
  currentClient = client;
  const rel = "../rel";
  const resolved = path.resolve(rel);

  await cmdAdd(["--issue", thread.item.htmlUrl, "--workdir", rel], flags({ json: true }));

  expect(getIssueThreadCalls).toEqual([{ path: resolved, number: 7 }]);
  expect(createTaskCalls.length).toBe(1);
  expect(createTaskCalls[0]!.workdir).toBe(resolved);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --issue is accepted case-insensitively against the thread's htmlUrl (sameIssueUrl, not exact normalizeIssueUrl equality)", async () => {
  reset();
  const thread = makeThread({
    item: makeItem({ htmlUrl: "https://github.com/owner/repo/issues/7" }),
  });
  const { client, createTaskCalls } = makeClient(thread);
  currentClient = client;

  await cmdAdd(
    ["--issue", "https://github.com/Owner/Repo/issues/7", "--workdir", "/tmp/acme-widgets"],
    flags({ json: true }),
  );

  expect(createTaskCalls.length).toBe(1);
  expect(createTaskCalls[0]!.issueUrl).toBe(thread.item.htmlUrl);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --issue whose thread has commentsError with loaded comments prints a partial warning and a partial prompt", async () => {
  reset();
  const commentsError =
    "GitLab requires a token to read this (401) — add a token for gitlab.com in Settings → Git host tokens";
  // The fixture keeps its loaded comments: a later-page failure is partial, not
  // "not fetched" (which is reserved for a thread with no loaded comments).
  const thread = makeThread({ commentsError });
  const { client, createTaskCalls } = makeClient(thread);
  currentClient = client;
  const dir = "/tmp/acme-widgets";

  await cmdAdd(["--issue", thread.item.htmlUrl, "--workdir", dir], flags({ json: false }));

  expect(outputs.some((line) => line.includes("comments partial") && line.includes(commentsError))).toBe(true);
  expect(createTaskCalls.length).toBe(1);
  expect(createTaskCalls[0]!.prompt).toContain("partial");
  expect(createTaskCalls[0]!.prompt).not.toContain("not fetched");
  // Non-JSON mode never prints a `warnings` array.
  expect(jsonOutputs).toEqual([]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --issue whose thread has commentsError folds it into --json's warnings array, not the plain-text path", async () => {
  reset();
  const commentsError = "the configured token was rejected";
  const thread = makeThread({ commentsError });
  const { client, createTaskCalls } = makeClient(thread);
  currentClient = client;
  const dir = "/tmp/acme-widgets";

  await cmdAdd(["--issue", thread.item.htmlUrl, "--workdir", dir], flags({ json: true }));

  expect(createTaskCalls.length).toBe(1);
  expect(createTaskCalls[0]!.prompt).toContain("partial");
  expect(createTaskCalls[0]!.prompt).not.toContain("not fetched");
  expect(jsonOutputs.length).toBe(1);
  expect((jsonOutputs[0] as { warnings?: string[] }).warnings).toEqual([commentsError]);
  // The warning text is never separately printed to stdout in JSON mode.
  expect(outputs).toEqual([]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --issue with no loaded comments keeps the not-fetched warning", async () => {
  reset();
  const commentsError = "GitLab requires a token to read this (401)";
  const thread = makeThread({ comments: [], commentsError });
  const { client, createTaskCalls } = makeClient(thread);
  currentClient = client;
  const dir = "/tmp/acme-widgets";

  await cmdAdd(["--issue", thread.item.htmlUrl, "--workdir", dir], flags({ json: false }));

  expect(outputs.some((line) => line.includes("comments not fetched") && line.includes(commentsError))).toBe(true);
  expect(createTaskCalls[0]!.prompt).toContain("not fetched");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --issue infers taskType from the thread's labels when --type is omitted", async () => {
  reset();
  const thread = makeThread({
    item: makeItem({ labels: [{ name: "kind/defect", color: null }] }),
  });
  const { client, createTaskCalls } = makeClient(thread);
  currentClient = client;
  const dir = "/tmp/acme-widgets";

  await cmdAdd(["--issue", thread.item.htmlUrl, "--workdir", dir], flags({ json: true }));

  expect(createTaskCalls.length).toBe(1);
  expect(createTaskCalls[0]!.taskType).toBe("bug");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --issue with an explicit --type keeps it, ignoring the thread's labels", async () => {
  reset();
  const thread = makeThread({
    item: makeItem({ labels: [{ name: "bug", color: null }] }),
  });
  const { client, createTaskCalls } = makeClient(thread);
  currentClient = client;
  const dir = "/tmp/acme-widgets";

  await cmdAdd(["--issue", thread.item.htmlUrl, "--workdir", dir, "--type", "spike"], flags({ json: true }));

  expect(createTaskCalls.length).toBe(1);
  expect(createTaskCalls[0]!.taskType).toBe("spike");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --issue with an explicit --type \"\" still infers taskType from the thread's labels", async () => {
  reset();
  const thread = makeThread({
    item: makeItem({ labels: [{ name: "bug", color: null }] }),
  });
  const { client, createTaskCalls } = makeClient(thread);
  currentClient = client;
  const dir = "/tmp/acme-widgets";

  await cmdAdd(["--issue", thread.item.htmlUrl, "--workdir", dir, "--type", ""], flags({ json: true }));

  expect(createTaskCalls.length).toBe(1);
  expect(createTaskCalls[0]!.taskType).toBe("bug");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --issue whose thread has unrelated (or no) labels falls back to the default task type", async () => {
  reset();
  const thread = makeThread({
    item: makeItem({ labels: [{ name: "good first issue", color: null }] }),
  });
  const { client, createTaskCalls } = makeClient(thread);
  currentClient = client;
  const dir = "/tmp/acme-widgets";

  await cmdAdd(["--issue", thread.item.htmlUrl, "--workdir", dir], flags({ json: true }));

  expect(createTaskCalls.length).toBe(1);
  expect(createTaskCalls[0]!.taskType).toBe("task");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --issue whose thread has no commentsError omits `warnings` from the --json result entirely", async () => {
  reset();
  const thread = makeThread();
  const { client } = makeClient(thread);
  currentClient = client;
  const dir = "/tmp/acme-widgets";

  await cmdAdd(["--issue", thread.item.htmlUrl, "--workdir", dir], flags({ json: true }));

  expect(jsonOutputs.length).toBe(1);
  expect(jsonOutputs[0] as object).not.toHaveProperty("warnings");
});

// ── chooseAddPath (pure) ─────────────────────────────────────────────────
//
// `cmdAdd` always runs with the mocked `isTTY: false`, so it can't exercise
// the TTY/wizard branch end-to-end without driving `@clack/prompts`. The
// branching itself is factored into this pure, directly-testable helper —
// these tests cover the fix for `--issue` alone wrongly bypassing the wizard
// (its issue-derived title/prompt used to make `o.title && prompt` look
// "complete" even in a real terminal session).

test.skipIf(AGETOR_WINDOWS_SKIP)("chooseAddPath: --issue alone (not explicit) in a TTY without --json goes to the wizard", () => {
  expect(chooseAddPath({ explicit: false, isTTY: true, json: false })).toBe("wizard");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("chooseAddPath: explicit --title + --prompt goes non-interactive even in a TTY without --json", () => {
  expect(chooseAddPath({ explicit: true, isTTY: true, json: false })).toBe("non-interactive");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("chooseAddPath: non-TTY always goes non-interactive, explicit or not", () => {
  expect(chooseAddPath({ explicit: false, isTTY: false, json: false })).toBe("non-interactive");
  expect(chooseAddPath({ explicit: true, isTTY: false, json: false })).toBe("non-interactive");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("chooseAddPath: --json always goes non-interactive, even in a TTY", () => {
  expect(chooseAddPath({ explicit: false, isTTY: true, json: true })).toBe("non-interactive");
});

// ── resolveInitialModel (pure) ───────────────────────────────────────────
//
// Seeds the interactive model picker from `lastModel:<kind>` the same way
// the webview's NewTaskForm / TaskLaunchPickers pickers validate their own
// seed — a stored id that's no longer offerable (e.g. a retired model)
// falls back to DEFAULT_MODEL instead of being re-offered as the
// pre-selected default via mergeModelOptions' unlisted-row rule.

test.skipIf(AGETOR_WINDOWS_SKIP)("resolveInitialModel: keeps a stored id that is still a curated row", () => {
  expect(resolveInitialModel("gemini", "gemini-4-argon", [])).toBe("gemini-4-argon");
  expect(resolveInitialModel("gemini", "gemini-3.8-flash", [])).toBe("gemini-3.8-flash");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("resolveInitialModel: a pruned gemini Flash id falls back to the default", () => {
  // gemini-3.7-flash / gemini-3.5-flash were pruned from the Gemini picker
  // (migration 066 rewrites the pref on disk too), so a stale one falls through.
  expect(resolveInitialModel("gemini", "gemini-3.7-flash", [])).toBe(DEFAULT_MODEL.gemini);
  expect(resolveInitialModel("gemini", "gemini-3.5-flash", [])).toBe(DEFAULT_MODEL.gemini);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("resolveInitialModel: falls back to DEFAULT_MODEL when the stored id was retired from the catalog", () => {
  expect(resolveInitialModel("gemini", "gemini-3-pro-preview", [])).toBe(DEFAULT_MODEL.gemini);
  expect(DEFAULT_MODEL.gemini).toBe("gemini-3.1-pro-preview");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("resolveInitialModel: falls back to DEFAULT_MODEL when no pref is stored", () => {
  expect(resolveInitialModel("gemini", undefined, [])).toBe(DEFAULT_MODEL.gemini);
  expect(resolveInitialModel("gemini", "", [])).toBe(DEFAULT_MODEL.gemini);
  expect(resolveInitialModel("codex", undefined, [])).toBe(DEFAULT_MODEL.codex);
  expect(resolveInitialModel("codex", "", [])).toBe(DEFAULT_MODEL.codex);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("resolveInitialModel: keeps a discovered-only id (fx account catalogs carry ids the curated list doesn't)", () => {
  const discovered: DiscoveredModel[] = [{ id: "google/gemini-3.7-flash", label: "Gemini 3.7 Flash" }];
  expect(resolveInitialModel("fx", "google/gemini-3.7-flash", discovered)).toBe("google/gemini-3.7-flash");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("resolveInitialModel: a suffixed cursor variant id is not a curated row, so it falls back to the default like the webview pickers do", () => {
  expect(resolveInitialModel("cursor", "gemini-3.8-flash-high", [])).toBe(DEFAULT_MODEL.cursor);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("resolveInitialModel: but the base cursor id is kept", () => {
  expect(resolveInitialModel("cursor", "gemini-3.8-flash", [])).toBe("gemini-3.8-flash");
  // A covered variant of Argon is not a picker row; the bare id is.
  expect(resolveInitialModel("cursor", "gemini-4-argon-high", [])).toBe(DEFAULT_MODEL.cursor);
  expect(resolveInitialModel("cursor", "gemini-4-argon", [])).toBe("gemini-4-argon");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("resolveInitialModel: codex/copilot — a built-in id their trusted catalog lacks is not a seed (it would be refused at start); no catalog or a logged-out one keeps it", () => {
  const codex: DiscoveredModel[] = [{ id: "gpt-6.1-sol" }, { id: "gpt-6.2-sol", cliDefault: true }];
  expect(resolveInitialModel("codex", "gpt-5.6-sol", codex)).toBe(DEFAULT_MODEL.codex);
  expect(DEFAULT_MODEL.codex).toBe("gpt-6.1-sol");
  // The owner's default is missing too: the CLI's own default row.
  expect(resolveInitialModel("codex", "gpt-5.6-sol", [{ id: "gpt-6.2-sol", cliDefault: true }])).toBe("gpt-6.2-sol");
  // Nothing trustworthy to judge by: the built-in row still seeds.
  expect(resolveInitialModel("codex", "gpt-5.6-sol", [])).toBe("gpt-5.6-sol");
  expect(resolveInitialModel("codex", "gpt-5.6-sol", codex, false)).toBe("gpt-5.6-sol");
  // A built-in id the catalog lists is kept.
  expect(resolveInitialModel("codex", "gpt-6.1-sol", codex)).toBe("gpt-6.1-sol");

  const copilot: DiscoveredModel[] = [{ id: "gpt-6.1-sol" }];
  expect(resolveInitialModel("copilot", "kimi-k3", copilot)).toBe(DEFAULT_MODEL.copilot);
  expect(resolveInitialModel("copilot", "kimi-k3", [])).toBe("kimi-k3");
  // Copilot's pinned Auto row is never dropped, so it always seeds.
  expect(resolveInitialModel("copilot", "auto", copilot)).toBe("auto");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("resolveInitialModel: a logged-out harness's discovered catalog is not consulted (mirrors mergeModelOptions rule 7) — discovered-only pref falls back, curated pref survives", () => {
  const discovered: DiscoveredModel[] = [{ id: "google/gemini-3.7-flash", label: "Gemini 3.7 Flash" }];
  expect(resolveInitialModel("fx", "google/gemini-3.7-flash", discovered, false)).toBe(DEFAULT_MODEL.fx);
  expect(resolveInitialModel("fx", "google/gemini-3.7-flash", discovered, true)).toBe("google/gemini-3.7-flash");
  expect(resolveInitialModel("fx", "google/gemini-3.7-flash", discovered, null)).toBe("google/gemini-3.7-flash");
  expect(resolveInitialModel("fx", "zai/glm-5v-turbo", discovered, false)).toBe("zai/glm-5v-turbo"); // curated row — kept even when logged out
});

// ── defaultNonInteractiveMode (pure) + cmdAdd mode seeding (Phase 8 F4,
// docs/plans/fix-fx-harness-rate-limit.md §3 review finding #9) ────────────
//
// Before this fix, `baseInput` forwarded `o.mode` verbatim, so a scripted
// (non-interactive) `agetor add` with no `--mode` stored a `null` mode and
// the task spawned on whatever bare launch-time fallback the driver picks —
// `auto` for fx specifically, its interactive-review mode that stalls
// without a Gateway reviewer on most accounts — instead of the picker's own
// default (`AGENT_OPTIONS[kind].modes[0]`, `yolo`/"Full access" for fx since
// the wave-2 reorder). `defaultNonInteractiveMode` seeds the gap; an
// explicit `--mode` is always preserved untouched.

test.skipIf(AGETOR_WINDOWS_SKIP)("defaultNonInteractiveMode: fx → yolo (AGENT_OPTIONS.fx.modes[0])", () => {
  expect(defaultNonInteractiveMode("fx")).toBe("yolo");
  expect(AGENT_OPTIONS.fx.modes[0]?.id).toBe("yolo");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("defaultNonInteractiveMode: codex/cursor/gemini/claude-code → auto (unchanged default)", () => {
  expect(defaultNonInteractiveMode("codex")).toBe("auto");
  expect(defaultNonInteractiveMode("cursor")).toBe("auto");
  expect(defaultNonInteractiveMode("gemini")).toBe("auto");
  expect(defaultNonInteractiveMode("claude-code")).toBe("auto");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("defaultNonInteractiveMode: an omitted or unrecognized --agent falls back to claude-code's modes, like the wizard's own harness-not-found fallback", () => {
  expect(defaultNonInteractiveMode(undefined)).toBe(AGENT_OPTIONS["claude-code"].modes[0]?.id);
  expect(defaultNonInteractiveMode("")).toBe(AGENT_OPTIONS["claude-code"].modes[0]?.id);
  // A custom additional-account harness id (not a built-in AgentKind) isn't
  // resolvable without an async harness lookup here — falls back the same
  // way, same as an unrecognized value.
  expect(defaultNonInteractiveMode("fx-2")).toBe(AGENT_OPTIONS["claude-code"].modes[0]?.id);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: a scripted fx add with no --mode stores mode 'yolo' (Full access), not left unset", async () => {
  reset();
  const { client, createTaskCalls } = makePlainClient();
  currentClient = client;

  await cmdAdd(["--title", "T", "--prompt", "P", "--agent", "fx"], flags());

  expect(createTaskCalls.length).toBe(1);
  expect(createTaskCalls[0]!.agent).toBe("fx");
  expect(createTaskCalls[0]!.mode).toBe("yolo");
});

// docs/plans/fx-0.0.10-compat.md §5 TT4 — a scripted (non-interactive, no
// --effort) fx add leaves `effort` unset on the createTask payload: the
// scripted path (`baseInput` in add.ts) only ever forwards `o.effort`, which
// is `undefined` unless `--effort` was passed — the server (createTask's own
// `input.effort ?? …` default, see orchestrator-fx.test.ts) is what resolves
// the null case to DEFAULT_EFFORT.fx ("auto"), not the CLI. This mirrors the
// scripted-mode test above: baseInput leaves the field to the server default
// rather than pre-resolving it client-side.
test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: a scripted fx add with no --effort leaves effort undefined on the createTask payload (the daemon's createTask resolves the default, not the CLI)", async () => {
  reset();
  const { client, createTaskCalls } = makePlainClient();
  currentClient = client;

  await cmdAdd(["--title", "T", "--prompt", "P", "--agent", "fx"], flags());

  expect(createTaskCalls.length).toBe(1);
  expect(createTaskCalls[0]!.agent).toBe("fx");
  expect(createTaskCalls[0]!.effort).toBeUndefined();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: a scripted fx add with an explicit --effort forwards it verbatim on the createTask payload", async () => {
  reset();
  const { client, createTaskCalls } = makePlainClient();
  currentClient = client;

  await cmdAdd(["--title", "T", "--prompt", "P", "--agent", "fx", "--effort", "high"], flags());

  expect(createTaskCalls.length).toBe(1);
  expect(createTaskCalls[0]!.effort).toBe("high");
});

// The interactive wizard's Effort step (add.ts's `wizard()`, ~line 508-512)
// seeds its `pickOption("Effort", efforts, …)` call from exactly this
// `supportedEfforts(kind, model, …)` expression. This suite's other tests
// can't drive `@clack/prompts` end to end (see the chooseAddPath comment
// block above — cmdAdd always runs with the mocked `isTTY: false`), so this
// pins the data the picker would render for fx's default model instead of
// driving the wizard itself.
test.skipIf(AGETOR_WINDOWS_SKIP)("the interactive picker's effort data for zai/glm-5.3-flash (fx's DEFAULT_MODEL) is exactly Max / High / Low / Model default, in that order", () => {
  const efforts = supportedEfforts("fx", "zai/glm-5.3-flash");
  expect(efforts.map((o) => o.id)).toEqual(["max", "high", "low", "auto"]);
  expect(efforts.map((o) => o.label)).toEqual(["Max thinking", "High", "Low", "Model default"]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: a scripted codex add with no --mode stores mode 'auto', matching the picker default", async () => {
  reset();
  const { client, createTaskCalls } = makePlainClient();
  currentClient = client;

  await cmdAdd(["--title", "T", "--prompt", "P", "--agent", "codex"], flags());

  expect(createTaskCalls.length).toBe(1);
  expect(createTaskCalls[0]!.agent).toBe("codex");
  expect(createTaskCalls[0]!.mode).toBe("auto");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: an explicit --mode is preserved verbatim, never overridden by the default seed", async () => {
  reset();
  const { client, createTaskCalls } = makePlainClient();
  currentClient = client;

  await cmdAdd(["--title", "T", "--prompt", "P", "--agent", "fx", "--mode", "ask"], flags());

  expect(createTaskCalls.length).toBe(1);
  expect(createTaskCalls[0]!.mode).toBe("ask");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: an add with no --agent at all defaults its mode via claude-code's modes[0] ('auto'), same as the wizard's fallback", async () => {
  reset();
  const { client, createTaskCalls } = makePlainClient();
  currentClient = client;

  await cmdAdd(["--title", "T", "--prompt", "P"], flags());

  expect(createTaskCalls.length).toBe(1);
  expect(createTaskCalls[0]!.agent).toBeUndefined();
  expect(createTaskCalls[0]!.mode).toBe("auto");
});

// ── --speed / --fast / --no-fast (docs/plans/fx-0.0.14-and-cursor-updates.md
// §3.1 "CLI alias") ───────────────────────────────────────────────────────

describe.skipIf(AGETOR_WINDOWS_SKIP)("--speed", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("parseAdd: --speed takes each tier", () => {
    expect(parseAdd(["--speed", "off"]).speed).toBe("off");
    expect(parseAdd(["--speed", "fast"]).speed).toBe("fast");
    expect(parseAdd(["--speed", "ultrafast"]).speed).toBe("ultrafast");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("parseAdd: --fast is --speed fast and --no-fast is --speed off", () => {
    expect(parseAdd(["--fast"]).speed).toBe("fast");
    expect(parseAdd(["--no-fast"]).speed).toBe("off");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("parseAdd: the later of several speed flags wins", () => {
    expect(parseAdd(["--speed", "ultrafast", "--fast"]).speed).toBe("fast");
    expect(parseAdd(["--fast", "--speed", "ultrafast"]).speed).toBe("ultrafast");
    expect(parseAdd(["--fast", "--no-fast"]).speed).toBe("off");
    expect(parseAdd(["--no-fast", "--fast"]).speed).toBe("fast");
    expect(parseAdd(["--speed", "fast", "--no-fast"]).speed).toBe("off");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("parseAdd: no speed flag leaves speed undefined", () => {
    expect(parseAdd(["--title", "T", "--prompt", "P"]).speed).toBeUndefined();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("parseAdd: an unknown --speed tier is a usage error naming the tiers", () => {
    expect(() => parseAdd(["--speed", "turbo"])).toThrow("'--speed' must be one of off, fast, ultrafast (got 'turbo')");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("parseAdd: --speed with no value (or a flag as its value) is refused", () => {
    expect(() => parseAdd(["--speed"])).toThrow("'--speed' needs a value");
    expect(() => parseAdd(["--speed", "--fast"])).toThrow("'--speed' needs a value");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: an invalid --speed fails before any request", async () => {
    reset();
    const { client, createTaskCalls } = makePlainClient();
    currentClient = client;
    await expect(cmdAdd(["--title", "T", "--prompt", "P", "--speed", "warp"], flags())).rejects.toThrow(
      /'--speed' must be one of off, fast, ultrafast/,
    );
    expect(createTaskCalls).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --speed ultrafast sends speed, never the legacy fast field", async () => {
    reset();
    const { client, createTaskCalls } = makePlainClient();
    currentClient = client;

    await cmdAdd(["--title", "T", "--prompt", "P", "--agent", "fx", "--speed", "ultrafast"], flags());

    expect(createTaskCalls.length).toBe(1);
    expect(createTaskCalls[0]!.speed).toBe("ultrafast");
    expect("fast" in createTaskCalls[0]!).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --fast sends speed fast and --no-fast sends speed off", async () => {
    reset();
    const { client, createTaskCalls } = makePlainClient();
    currentClient = client;

    await cmdAdd(["--title", "T", "--prompt", "P", "--agent", "cursor", "--fast"], flags());
    await cmdAdd(["--title", "T", "--prompt", "P", "--agent", "cursor", "--no-fast"], flags());

    expect(createTaskCalls.map((c) => c.speed)).toEqual(["fast", "off"]);
    expect(createTaskCalls.some((c) => "fast" in c)).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: the later speed flag is the one sent", async () => {
    reset();
    const { client, createTaskCalls } = makePlainClient();
    currentClient = client;

    await cmdAdd(["--title", "T", "--prompt", "P", "--agent", "fx", "--fast", "--speed", "ultrafast"], flags());

    expect(createTaskCalls[0]!.speed).toBe("ultrafast");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: no speed flag leaves speed to the server's default", async () => {
    reset();
    const { client, createTaskCalls } = makePlainClient();
    currentClient = client;

    await cmdAdd(["--title", "T", "--prompt", "P", "--agent", "codex"], flags());

    expect(createTaskCalls[0]!.speed).toBeUndefined();
  });

  // The wizard's Speed step reads exactly this helper (cmdAdd itself always
  // runs with the mocked `isTTY: false`, so the step isn't driven here).

  test.skipIf(AGETOR_WINDOWS_SKIP)("wizardSpeedChoices: a kind with nothing beyond off offers no step", () => {
    expect(wizardSpeedChoices("claude-code", DEFAULT_MODEL["claude-code"], null, [])).toEqual([]);
    expect(wizardSpeedChoices("codex", DEFAULT_MODEL.codex, "high", [])).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("wizardSpeedChoices: fx offers the tiers discovery flagged on the selected model row", () => {
    const rows = [
      { id: "vendor/model-a", label: "A", fast: true, ultrafast: true },
      { id: "vendor/model-b", label: "B", fast: true },
      { id: "vendor/model-c", label: "C" },
    ];
    expect(wizardSpeedChoices("fx", "vendor/model-a", "auto", rows).map((o) => o.id)).toEqual([
      "off",
      "fast",
      "ultrafast",
    ]);
    expect(wizardSpeedChoices("fx", "vendor/model-b", "auto", rows).map((o) => o.id)).toEqual(["off", "fast"]);
    expect(wizardSpeedChoices("fx", "vendor/model-c", "auto", rows)).toEqual([]);
    // A model with no merged row (nothing discovered) offers nothing beyond off.
    expect(wizardSpeedChoices("fx", "vendor/unknown", "auto", rows)).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("wizardSpeedChoices: cursor offers Fast exactly when the model/effort pair has a Fast variant", () => {
    const fastCapable = AGENT_OPTIONS.cursor.models.find((m) =>
      [null, ...supportedEfforts("cursor", m.id).map((e) => e.id)].some((e) => cursorModelSupportsFast(m.id, e)),
    );
    expect(fastCapable).toBeDefined();
    const effort =
      [null, ...supportedEfforts("cursor", fastCapable!.id).map((e) => e.id)].find((e) =>
        cursorModelSupportsFast(fastCapable!.id, e),
      ) ?? null;
    expect(wizardSpeedChoices("cursor", fastCapable!.id, effort, []).map((o) => o.id)).toEqual(["off", "fast"]);
    const notCapable = AGENT_OPTIONS.cursor.models.find(
      (m) => ![null, ...supportedEfforts("cursor", m.id).map((e) => e.id)].some((e) => cursorModelSupportsFast(m.id, e)),
    );
    if (notCapable) expect(wizardSpeedChoices("cursor", notCapable.id, null, [])).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("wizardSpeedChoices: rows carry the shared Off / Fast / Ultrafast labels", () => {
    const rows = [{ id: "vendor/model-a", label: "A", fast: true, ultrafast: true }];
    expect(wizardSpeedChoices("fx", "vendor/model-a", null, rows).map((o) => o.label)).toEqual([
      "Off",
      "Fast",
      "Ultrafast",
    ]);
  });
});

// ── --profile (docs/plans/agent-profiles.md §3 D13, TT6) ────────────────
//
// `--profile <id|name>` launches a task from a saved AgentProfile instead of
// picking harness/model/mode/effort by hand. `assertProfileFlagCombo` (not
// exported — checked through `cmdAdd`'s thrown usage error) rejects
// combining it with any of the six manual fields; `baseInput` (not exported
// either) sends only `agentProfileId` and omits agent/model/mode/effort/
// speed/maxMode entirely when a profile id is present; ref resolution goes
// through the already-unit-tested `matchAgentProfileRef`.

describe.skipIf(AGETOR_WINDOWS_SKIP)("--profile", () => {
  // ── parseAdd ───────────────────────────────────────────────────────────

  test.skipIf(AGETOR_WINDOWS_SKIP)("parseAdd: --profile <ref> sets profile", () => {
    const o = parseAdd(["--profile", "Reviewer"]);
    expect(o.profile).toBe("Reviewer");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("parseAdd: no --profile leaves profile undefined", () => {
    const o = parseAdd(["--title", "T", "--prompt", "P"]);
    expect(o.profile).toBeUndefined();
  });

  // ── assertProfileFlagCombo, exercised through cmdAdd's thrown usage error ──
  //
  // The guard fires before `getClient` is ever called (it's the first thing
  // `cmdAdd` does after `parseAdd`), so no fake client / --title / --prompt
  // is needed to observe it — the promise rejects synchronously-caused
  // before any await that would need one.

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --profile combined with --agent throws the usage error", async () => {
    reset();
    await expect(
      cmdAdd(["--profile", "Reviewer", "--agent", "codex"], flags()),
    ).rejects.toThrow(/--profile cannot be combined with --agent\/--model\/--mode\/--effort\/--speed\/--fast\/--max-mode/);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --profile combined with --model throws the usage error", async () => {
    reset();
    await expect(
      cmdAdd(["--profile", "Reviewer", "--model", "gpt-6-astra"], flags()),
    ).rejects.toThrow(/--profile cannot be combined/);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --profile combined with --mode throws the usage error", async () => {
    reset();
    await expect(
      cmdAdd(["--profile", "Reviewer", "--mode", "auto"], flags()),
    ).rejects.toThrow(/--profile cannot be combined/);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --profile combined with --effort throws the usage error", async () => {
    reset();
    await expect(
      cmdAdd(["--profile", "Reviewer", "--effort", "high"], flags()),
    ).rejects.toThrow(/--profile cannot be combined/);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --profile combined with --speed throws the usage error", async () => {
    reset();
    await expect(cmdAdd(["--profile", "Reviewer", "--speed", "ultrafast"], flags())).rejects.toThrow(
      /--profile cannot be combined/,
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --profile combined with --speed off throws the usage error too", async () => {
    reset();
    await expect(cmdAdd(["--profile", "Reviewer", "--speed", "off"], flags())).rejects.toThrow(
      /--profile cannot be combined/,
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --profile combined with --fast throws the usage error", async () => {
    reset();
    await expect(cmdAdd(["--profile", "Reviewer", "--fast"], flags())).rejects.toThrow(
      /--profile cannot be combined/,
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --profile combined with --no-fast throws the usage error", async () => {
    reset();
    await expect(cmdAdd(["--profile", "Reviewer", "--no-fast"], flags())).rejects.toThrow(
      /--profile cannot be combined/,
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --profile combined with --max-mode throws the usage error", async () => {
    reset();
    await expect(cmdAdd(["--profile", "Reviewer", "--max-mode"], flags())).rejects.toThrow(
      /--profile cannot be combined/,
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --profile combined with --no-max-mode throws the usage error", async () => {
    reset();
    await expect(cmdAdd(["--profile", "Reviewer", "--no-max-mode"], flags())).rejects.toThrow(
      /--profile cannot be combined/,
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --profile alone (no conflicting flags) passes the combo guard and proceeds to resolve it", async () => {
    reset();
    const { client, createTaskCalls } = makeProfileClient([makeAgentProfile()]);
    currentClient = client;

    await cmdAdd(["--title", "T", "--prompt", "P", "--profile", "Reviewer"], flags());

    // Reaching createTask at all proves the combo guard didn't throw.
    expect(createTaskCalls.length).toBe(1);
  });

  // ── ref resolution (matchAgentProfileRef, already unit-tested elsewhere —
  // one integration-style assertion each for id and name is enough here) ──

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --profile resolves by exact id", async () => {
    reset();
    const profile = makeAgentProfile({ id: "abc-123", name: "Reviewer" });
    const { client, createTaskCalls } = makeProfileClient([profile]);
    currentClient = client;

    await cmdAdd(["--title", "T", "--prompt", "P", "--profile", "abc-123"], flags());

    expect(createTaskCalls.length).toBe(1);
    expect(createTaskCalls[0]!.agentProfileId).toBe("abc-123");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --profile resolves by case-insensitive, trimmed name", async () => {
    reset();
    const profile = makeAgentProfile({ id: "abc-123", name: "Reviewer" });
    const { client, createTaskCalls } = makeProfileClient([profile]);
    currentClient = client;

    await cmdAdd(["--title", "T", "--prompt", "P", "--profile", "  REVIEWER  "], flags());

    expect(createTaskCalls.length).toBe(1);
    expect(createTaskCalls[0]!.agentProfileId).toBe("abc-123");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --profile with an unknown ref throws, never calling createTask", async () => {
    reset();
    const { client, createTaskCalls } = makeProfileClient([makeAgentProfile({ name: "Reviewer" })]);
    currentClient = client;

    // `matchAgentProfileRef` itself says "agent" (shared, non-CLI vocabulary)
    // — `cmdAdd` must rewrite it to "profile" via `asProfileError` before it
    // reaches the user, same as `agetor profile`'s CLI boundary.
    await expect(
      cmdAdd(["--title", "T", "--prompt", "P", "--profile", "does-not-exist"], flags()),
    ).rejects.toThrow(/unknown profile "does-not-exist"/);
    expect(createTaskCalls).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --profile with an ambiguous name throws, never calling createTask", async () => {
    reset();
    const { client, createTaskCalls } = makeProfileClient([
      makeAgentProfile({ id: "a", name: "Reviewer" }),
      makeAgentProfile({ id: "b", name: "Reviewer" }),
    ]);
    currentClient = client;

    await expect(
      cmdAdd(["--title", "T", "--prompt", "P", "--profile", "Reviewer"], flags()),
    ).rejects.toThrow(/ambiguous profile "Reviewer"/);
    expect(createTaskCalls).toEqual([]);
  });

  // ── baseInput's profile branch: agentProfileId replaces the whole manual
  // agent/model/mode/effort/speed/maxMode block ───────────────────────────

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: a --profile task carries agentProfileId and omits agent/model/mode/effort/speed/maxMode entirely", async () => {
    reset();
    const { client, createTaskCalls } = makeProfileClient([makeAgentProfile({ id: "abc-123", name: "Reviewer" })]);
    currentClient = client;

    await cmdAdd(["--title", "T", "--prompt", "P", "--profile", "Reviewer"], flags());

    expect(createTaskCalls.length).toBe(1);
    const input = createTaskCalls[0]!;
    expect(input.agentProfileId).toBe("abc-123");
    expect(input.agent).toBeUndefined();
    expect(input.model).toBeUndefined();
    expect(input.effort).toBeUndefined();
    expect(input.speed).toBeUndefined();
    expect("fast" in input).toBe(false);
    expect(input.maxMode).toBeUndefined();
    // Also proves `defaultNonInteractiveMode`'s fill-the-gap fallback is
    // skipped for a profile add (`if (!o.mode && !o.profile) …`) — a manual
    // add with no --agent stores mode "auto" (see the test above), but a
    // profile add must leave mode alone entirely, letting the profile supply
    // it server-side.
    expect(input.mode).toBeUndefined();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --profile still carries workdir/isolation/baseRef/taskType/references through baseInput normally", async () => {
    reset();
    const { client, createTaskCalls } = makeProfileClient([makeAgentProfile({ id: "abc-123", name: "Reviewer" })]);
    currentClient = client;

    await cmdAdd(
      [
        "--title",
        "T",
        "--prompt",
        "P",
        "--profile",
        "Reviewer",
        "--workdir",
        "/tmp/acme-widgets",
        "--isolation",
        "none",
        "--type",
        "bug",
      ],
      flags(),
    );

    expect(createTaskCalls.length).toBe(1);
    const input = createTaskCalls[0]!;
    expect(input.agentProfileId).toBe("abc-123");
    expect(input.workdir).toBe("/tmp/acme-widgets");
    expect(input.isolation).toBe("none");
    expect(input.taskType).toBe("bug");
  });
});

// ── --pipeline (docs/plans/pipelines.md §3 T7) ───────────────────────────
//
// `--pipeline <id|name>` launches a task from a saved Pipeline instead of a
// single agent — the created task becomes the pipeline's parent (board)
// task. `assertPipelineFlagCombo` (not exported — checked through cmdAdd's
// thrown usage error) rejects combining it with `--profile` or any of the
// six manual-launch fields; `baseInput` (not exported either) sends only
// `pipelineId` and omits agentProfileId/agent/model/mode/effort/speed/
// maxMode entirely when a pipeline id is present; ref resolution goes
// through the already-unit-tested `matchPipelineRef`.

describe.skipIf(AGETOR_WINDOWS_SKIP)("--pipeline", () => {
  // ── parseAdd ───────────────────────────────────────────────────────────

  test.skipIf(AGETOR_WINDOWS_SKIP)("parseAdd: --pipeline <ref> sets pipeline", () => {
    const o = parseAdd(["--pipeline", "Bug fix flow"]);
    expect(o.pipeline).toBe("Bug fix flow");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("parseAdd: no --pipeline leaves pipeline undefined", () => {
    const o = parseAdd(["--title", "T", "--prompt", "P"]);
    expect(o.pipeline).toBeUndefined();
  });

  // ── assertPipelineFlagCombo, exercised through cmdAdd's thrown usage error ──

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --pipeline combined with --profile throws the usage error", async () => {
    reset();
    await expect(
      cmdAdd(["--pipeline", "Bug fix flow", "--profile", "Reviewer"], flags()),
    ).rejects.toThrow(/--pipeline cannot be combined with --profile\/--agent\/--model\/--mode\/--effort\/--speed\/--fast\/--max-mode/);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --pipeline combined with --agent throws the usage error", async () => {
    reset();
    await expect(
      cmdAdd(["--pipeline", "Bug fix flow", "--agent", "codex"], flags()),
    ).rejects.toThrow(/--pipeline cannot be combined/);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --pipeline combined with --model throws the usage error", async () => {
    reset();
    await expect(
      cmdAdd(["--pipeline", "Bug fix flow", "--model", "gpt-6-astra"], flags()),
    ).rejects.toThrow(/--pipeline cannot be combined/);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --pipeline combined with --mode throws the usage error", async () => {
    reset();
    await expect(
      cmdAdd(["--pipeline", "Bug fix flow", "--mode", "auto"], flags()),
    ).rejects.toThrow(/--pipeline cannot be combined/);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --pipeline combined with --effort throws the usage error", async () => {
    reset();
    await expect(
      cmdAdd(["--pipeline", "Bug fix flow", "--effort", "high"], flags()),
    ).rejects.toThrow(/--pipeline cannot be combined/);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --pipeline combined with --speed throws the usage error", async () => {
    reset();
    await expect(cmdAdd(["--pipeline", "Bug fix flow", "--speed", "fast"], flags())).rejects.toThrow(
      /--pipeline cannot be combined/,
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --pipeline combined with --fast throws the usage error", async () => {
    reset();
    await expect(cmdAdd(["--pipeline", "Bug fix flow", "--fast"], flags())).rejects.toThrow(
      /--pipeline cannot be combined/,
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --pipeline combined with --no-fast throws the usage error", async () => {
    reset();
    await expect(cmdAdd(["--pipeline", "Bug fix flow", "--no-fast"], flags())).rejects.toThrow(
      /--pipeline cannot be combined/,
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --pipeline combined with --max-mode throws the usage error", async () => {
    reset();
    await expect(cmdAdd(["--pipeline", "Bug fix flow", "--max-mode"], flags())).rejects.toThrow(
      /--pipeline cannot be combined/,
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --pipeline combined with --no-max-mode throws the usage error", async () => {
    reset();
    await expect(cmdAdd(["--pipeline", "Bug fix flow", "--no-max-mode"], flags())).rejects.toThrow(
      /--pipeline cannot be combined/,
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --pipeline alone (no conflicting flags) passes the combo guard and proceeds to resolve it", async () => {
    reset();
    const { client, createTaskCalls } = makePipelineClient([makePipeline()]);
    currentClient = client;

    await cmdAdd(["--title", "T", "--prompt", "P", "--pipeline", "Bug fix flow"], flags());

    // Reaching createTask at all proves the combo guard didn't throw.
    expect(createTaskCalls.length).toBe(1);
  });

  // ── ref resolution (matchPipelineRef, already unit-tested elsewhere — one
  // integration-style assertion each for id and name is enough here) ──────

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --pipeline resolves by exact id", async () => {
    reset();
    const pipeline = makePipeline({ id: "abc-123", name: "Bug fix flow" });
    const { client, createTaskCalls } = makePipelineClient([pipeline]);
    currentClient = client;

    await cmdAdd(["--title", "T", "--prompt", "P", "--pipeline", "abc-123"], flags());

    expect(createTaskCalls.length).toBe(1);
    expect(createTaskCalls[0]!.pipelineId).toBe("abc-123");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --pipeline resolves by case-insensitive, trimmed name", async () => {
    reset();
    const pipeline = makePipeline({ id: "abc-123", name: "Bug fix flow" });
    const { client, createTaskCalls } = makePipelineClient([pipeline]);
    currentClient = client;

    await cmdAdd(["--title", "T", "--prompt", "P", "--pipeline", "  BUG FIX FLOW  "], flags());

    expect(createTaskCalls.length).toBe(1);
    expect(createTaskCalls[0]!.pipelineId).toBe("abc-123");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --pipeline with an unknown ref throws, never calling createTask", async () => {
    reset();
    const { client, createTaskCalls } = makePipelineClient([makePipeline({ name: "Bug fix flow" })]);
    currentClient = client;

    await expect(
      cmdAdd(["--title", "T", "--prompt", "P", "--pipeline", "does-not-exist"], flags()),
    ).rejects.toThrow(/unknown pipeline "does-not-exist"/);

    expect(createTaskCalls.length).toBe(0);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --pipeline with an ambiguous name throws, never calling createTask", async () => {
    reset();
    const { client, createTaskCalls } = makePipelineClient([
      makePipeline({ id: "a", name: "Bug fix flow" }),
      makePipeline({ id: "b", name: "Bug fix flow" }),
    ]);
    currentClient = client;

    await expect(
      cmdAdd(["--title", "T", "--prompt", "P", "--pipeline", "Bug fix flow"], flags()),
    ).rejects.toThrow(/ambiguous pipeline "Bug fix flow"/);

    expect(createTaskCalls.length).toBe(0);
  });

  // ── baseInput's pipeline branch: pipelineId replaces the whole manual
  // agent/model/mode/effort/speed/maxMode AND agentProfileId block ────────

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: a --pipeline task carries pipelineId and omits agentProfileId/agent/model/mode/effort/speed/maxMode entirely", async () => {
    reset();
    const { client, createTaskCalls } = makePipelineClient([makePipeline({ id: "abc-123", name: "Bug fix flow" })]);
    currentClient = client;

    await cmdAdd(["--title", "T", "--prompt", "P", "--pipeline", "Bug fix flow"], flags());

    expect(createTaskCalls.length).toBe(1);
    const input = createTaskCalls[0]!;
    expect(input.pipelineId).toBe("abc-123");
    expect(input.agentProfileId).toBeUndefined();
    expect(input.agent).toBeUndefined();
    expect(input.model).toBeUndefined();
    expect(input.effort).toBeUndefined();
    expect(input.speed).toBeUndefined();
    expect("fast" in input).toBe(false);
    expect(input.maxMode).toBeUndefined();
    // Also proves the non-interactive mode-fill fallback is skipped for a
    // pipeline add (`if (!o.mode && !o.profile && !o.pipeline) …`), same as
    // for --profile — the pipeline supplies mode server-side (per step).
    expect(input.mode).toBeUndefined();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --pipeline still carries workdir/isolation/baseRef/taskType/references through baseInput normally", async () => {
    reset();
    const { client, createTaskCalls } = makePipelineClient([makePipeline({ id: "abc-123", name: "Bug fix flow" })]);
    currentClient = client;

    await cmdAdd(
      [
        "--title",
        "T",
        "--prompt",
        "P",
        "--pipeline",
        "Bug fix flow",
        "--workdir",
        "/tmp/acme-widgets",
        "--isolation",
        "none",
        "--type",
        "bug",
      ],
      flags(),
    );

    expect(createTaskCalls.length).toBe(1);
    const input = createTaskCalls[0]!;
    expect(input.pipelineId).toBe("abc-123");
    expect(input.workdir).toBe("/tmp/acme-widgets");
    expect(input.isolation).toBe("none");
    expect(input.taskType).toBe("bug");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("--opencode-server (retired: accepted, warned about, never sent)", () => {
  const NOTICE = "--opencode-server is no longer used: OpenCode 2 tasks run on an agetor-managed server";

  /** Run `fn` with stderr captured, restoring the real writer afterwards. */
  async function captureStderr<T>(fn: () => Promise<T>): Promise<{ result: T; stderr: string }> {
    const real = process.stderr.write.bind(process.stderr);
    let stderr = "";
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
      return true;
    }) as typeof process.stderr.write;
    try {
      return { result: await fn(), stderr };
    } finally {
      process.stderr.write = real;
    }
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("parseAdd: still validates the value, refusing anything but shared | standalone", () => {
    expect(parseAdd(["--opencode-server", "shared"]).opencodeServerIgnored).toBe(true);
    expect(parseAdd(["--opencode-server", "standalone"]).opencodeServerIgnored).toBe(true);
    expect(parseAdd(["--title", "T"]).opencodeServerIgnored).toBeUndefined();
    expect(() => parseAdd(["--opencode-server", "Shared"])).toThrow(
      "'--opencode-server' must be one of shared, standalone (got 'Shared')",
    );
    expect(() => parseAdd(["--opencode-server"])).toThrow("'--opencode-server' needs a value");
    // A typed value is echoed escaped, never as a raw control character.
    expect(() => parseAdd(["--opencode-server", "x\u001b[2J"])).toThrow("(got 'x\\u001b[2J')");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: the flag is NOT sent on the create payload, and one stderr line says why", async () => {
    reset();
    const { client, createTaskCalls } = makePlainClient();
    currentClient = client;
    const { stderr } = await captureStderr(() =>
      cmdAdd(["--title", "T", "--prompt", "P", "--agent", "opencode", "--opencode-server", "standalone"], flags()),
    );
    expect(createTaskCalls.length).toBe(1);
    expect("opencodeServer" in createTaskCalls[0]!).toBe(false);
    expect(createTaskCalls[0]!.agent).toBe("opencode");
    expect(stderr.split("\n").filter((l) => l.includes(NOTICE)).length).toBe(1);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: no flag, no warning", async () => {
    reset();
    const { client } = makePlainClient();
    currentClient = client;
    const { stderr } = await captureStderr(() =>
      cmdAdd(["--title", "T", "--prompt", "P", "--agent", "opencode"], flags()),
    );
    expect(stderr).not.toContain("no longer used");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: an invalid --opencode-server still fails before any request", async () => {
    reset();
    const { client, createTaskCalls } = makePlainClient();
    currentClient = client;
    await expect(cmdAdd(["--title", "T", "--prompt", "P", "--opencode-server", "both"], flags())).rejects.toThrow(
      /'--opencode-server' must be one of shared, standalone/,
    );
    expect(createTaskCalls).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --profile with --opencode-server is no longer a usage error (the flag does nothing)", async () => {
    reset();
    const { client, createTaskCalls } = makeProfileClient([makeAgentProfile()]);
    currentClient = client;
    const { stderr } = await captureStderr(() =>
      cmdAdd(["--title", "T", "--prompt", "P", "--profile", "Reviewer", "--opencode-server", "shared"], flags()),
    );
    expect(createTaskCalls.length).toBe(1);
    expect(createTaskCalls[0]!.agentProfileId).toBe("profile-1");
    expect("opencodeServer" in createTaskCalls[0]!).toBe(false);
    expect(stderr).toContain(NOTICE);
    // The real manual-launch flags still conflict with --profile.
    await expect(cmdAdd(["--profile", "Reviewer", "--agent", "codex"], flags())).rejects.toThrow(
      /--profile cannot be combined with/,
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the add wizard has no OpenCode server step", () => {
    expect(addModule).not.toHaveProperty("wizardOpencodeServerChoices");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("opencode ask mode", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("parseAdd takes --mode ask and cmdAdd sends it to the core verbatim", async () => {
    expect(parseAdd(["--agent", "opencode", "--mode", "ask"])).toMatchObject({ agent: "opencode", mode: "ask" });
    reset();
    const { client, createTaskCalls } = makePlainClient();
    currentClient = client;
    await cmdAdd(["--title", "T", "--prompt", "P", "--agent", "opencode", "--mode", "ask"], flags());
    expect(createTaskCalls[0]).toMatchObject({ agent: "opencode", mode: "ask" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the wizard's Mode step (AGENT_OPTIONS) offers ask for opencode", () => {
    expect(AGENT_OPTIONS.opencode.modes.map((m) => m.id)).toContain("ask");
  });
});

// ── --repo (multi-repository, issue #291) ────────────────────────────────

test.skipIf(AGETOR_WINDOWS_SKIP)("parseAdd: --repo is repeatable and splits an optional =ref", () => {
  const o = parseAdd(["--title", "T", "--prompt", "P", "--repo", "/a", "--repo", "/b=main"]);
  expect(o.repos).toEqual([{ path: "/a" }, { path: "/b", baseRef: "main" }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("parseAdd: no --repo leaves the list empty", () => {
  expect(parseAdd(["--title", "T", "--prompt", "P"]).repos).toEqual([]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("parseRepoSpec: an existing path containing '=' is not split into a different repo", () => {
  // A real directory name may contain '='. Splitting on the last one silently
  // targeted the parent path (or a sibling) with a bogus base ref.
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-repo="));
  try {
    mkdirSync(path.join(dir, "work"), { recursive: true });
    expect(parseRepoSpec(dir)).toEqual({ path: dir });
    expect(parseRepoSpec(path.join(dir, "work"))).toEqual({ path: path.join(dir, "work") });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("parseRepoSpec: a non-existent <path>=<ref> still splits, and a bare path stays whole", () => {
  expect(parseRepoSpec("/definitely/missing/app=main")).toEqual({
    path: "/definitely/missing/app",
    baseRef: "main",
  });
  expect(parseRepoSpec("/definitely/missing/app")).toEqual({ path: "/definitely/missing/app" });
  // An empty ref after '=' is treated as "no ref" rather than an empty string.
  expect(parseRepoSpec("/definitely/missing/app=")).toEqual({ path: "/definitely/missing/app" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --repo sends repositories and forces worktree isolation", async () => {
  const { client, createTaskCalls } = makePlainClient();
  currentClient = client;
  await cmdAdd(
    ["--title", "Multi", "--prompt", "Do it", "--workdir", "/tmp/frontend", "--repo", "/tmp/frontend", "--repo", "/tmp/backend=b1"],
    flags(),
  );
  expect(createTaskCalls).toHaveLength(1);
  const input = createTaskCalls[0]!;
  expect(input.repositories).toEqual([
    { path: "/tmp/frontend" },
    { path: "/tmp/backend", baseRef: "b1" },
  ]);
  expect(input.isolation).toBe("worktree");
  expect(input.workdir).toBe("/tmp/frontend");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --workdir alongside --repo is the first repository, not silently dropped (review S16)", async () => {
  // `--workdir A --repo B` used to send only B: A vanished without a word.
  const { client, createTaskCalls } = makePlainClient();
  currentClient = client;
  await cmdAdd(
    ["--title", "Pair", "--prompt", "Do it", "--repo", "/tmp/second", "--workdir", "/tmp/first"],
    flags(),
  );
  expect(createTaskCalls).toHaveLength(1);
  const input = createTaskCalls[0]!;
  expect(input.repositories).toEqual([{ path: "/tmp/first" }, { path: "/tmp/second" }]);
  expect(input.workdir).toBe("/tmp/first");
  expect(input.isolation).toBe("worktree");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("normalizeRepoSelection: --workdir leads, duplicates collapse, a duplicate's ref fills the kept entry", () => {
  expect(normalizeRepoSelection(undefined, [])).toEqual([]);
  // No --repo: --workdir keeps its single-repository meaning.
  expect(normalizeRepoSelection("/w", [])).toEqual([]);
  expect(normalizeRepoSelection("/w", [{ path: "/a" }])).toEqual([{ path: "/w" }, { path: "/a" }]);
  expect(normalizeRepoSelection("/w", [{ path: "/a" }, { path: "/w/", baseRef: "main" }, { path: "/a", baseRef: "x" }])).toEqual([
    { path: "/w", baseRef: "main" },
    { path: "/a", baseRef: "x" },
  ]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: one --repo is sent as an ordinary single-repository task (review S14)", async () => {
  // A one-entry `repositories` made the server validate the path as a git
  // repo, refusing the plain folder `--isolation none` has always accepted.
  const { client, createTaskCalls } = makePlainClient();
  currentClient = client;
  await cmdAdd(
    ["--title", "One", "--prompt", "Do it", "--repo", "/tmp/plain-folder=release", "--isolation", "none", "--base-ref", "main"],
    flags(),
  );
  const input = createTaskCalls[0]!;
  expect(input.repositories).toBeUndefined();
  expect(input.workdir).toBe("/tmp/plain-folder");
  expect(input.isolation).toBe("none");
  // The entry's own =ref wins over --base-ref, as it does server-side.
  expect(input.baseRef).toBe("release");

  // The same path twice (or --workdir naming it again) is still one repository.
  createTaskCalls.length = 0;
  await cmdAdd(
    ["--title", "One", "--prompt", "Do it", "--workdir", "/tmp/plain-folder", "--repo", "/tmp/plain-folder", "--base-ref", "main"],
    flags(),
  );
  expect(createTaskCalls[0]!.repositories).toBeUndefined();
  expect(createTaskCalls[0]!.workdir).toBe("/tmp/plain-folder");
  expect(createTaskCalls[0]!.baseRef).toBe("main");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: --isolation none with two repositories is a usage error, never a silent override (review S15)", async () => {
  const { client, createTaskCalls } = makePlainClient();
  currentClient = client;
  await expect(
    cmdAdd(
      ["--title", "T", "--prompt", "P", "--repo", "/tmp/a", "--repo", "/tmp/b", "--isolation", "none"],
      flags(),
    ),
  ).rejects.toThrow("--isolation none cannot be used with two or more repositories");
  expect(createTaskCalls).toHaveLength(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: an older core that ignores repositories fails loudly and does not start the task (review S18)", async () => {
  const createTaskCalls: CreateTaskInput[] = [];
  const startTaskCalls: string[] = [];
  currentClient = {
    // A pre-multi-repository core drops the unknown field: no `repositories`.
    listCrews: async () => [],
    createTask: async (input: CreateTaskInput) => {
      createTaskCalls.push(input);
      return { id: "oldcore-task-id", title: input.title, workdir: input.workdir } as unknown as Task;
    },
    startTask: async (id: string) => {
      startTaskCalls.push(id);
      return {};
    },
  } as unknown as AgetorClient;
  await expect(
    cmdAdd(["--title", "T", "--prompt", "P", "--repo", "/tmp/a", "--repo", "/tmp/b", "--start"], flags()),
  ).rejects.toThrow(/core is too old for multi-repository tasks.*oldcore-.*\/tmp\/a/);
  expect(createTaskCalls).toHaveLength(1);
  expect(startTaskCalls).toEqual([]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: selections the core collapsed to one git root get a note, not an error (review S18)", async () => {
  outputs.length = 0;
  currentClient = {
    listCrews: async () => [],
    createTask: async (input: CreateTaskInput) => createdTask("collapsed-task", input, 1),
  } as unknown as AgetorClient;
  await cmdAdd(["--title", "T", "--prompt", "P", "--repo", "/tmp/mono/a", "--repo", "/tmp/mono/b"], flags());
  expect(outputs.some((l) => l.includes("created as a single-repository task"))).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("repositorySetOutcome: only a missing field on a 2+ request means an old core", () => {
  const two = { repositories: [{ path: "/a" }, { path: "/b" }] };
  expect(repositorySetOutcome({}, {})).toBe("ok");
  expect(repositorySetOutcome(two, {})).toBe("core-too-old");
  expect(repositorySetOutcome(two, { repositories: [] })).toBe("collapsed");
  expect(repositorySetOutcome(two, { repositories: [{} as never, {} as never] })).toBe("ok");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("collapsedRepositoriesNote follows the core's multiRepo verdict, not the kept count (round 15)", () => {
  const three = { repositories: [{ path: "/a" }, { path: "/b" }, { path: "/c" }] };
  const one = [{ path: "/a", name: "a" } as never];
  // The core kept one entry but made it a multi task: not "single-repository".
  expect(collapsedRepositoriesNote(three, { repositories: one, multiRepo: true })).toBe(
    "2 selected paths shared a git repository with another selection; the task has 1 repository",
  );
  expect(collapsedRepositoriesNote(three, { repositories: one, multiRepo: false })).toContain(
    "created as a single-repository task",
  );
  // An older core's answer (no `multiRepo`) still decides by the count.
  expect(collapsedRepositoriesNote(three, { repositories: one })).toContain("created as a single-repository task");
});

// ── add wizard: multi-select repositories (issue #291 review M1) ─────────
//
// The owner chose full CLI + TUI parity, which includes picking several
// repositories in the interactive wizard — not only the repeatable
// `--repo` flag. These tests drive `cmdAdd` through the real `wizard()` with
// `@clack/prompts` scripted above.

function makeWizardClient(projects: Array<{ path: string; name?: string }>) {
  const createTaskCalls: CreateTaskInput[] = [];
  const client = {
    listHarnesses: async () => ({ harnesses: [], statuses: [] }),
    getPreferences: async () => ({}),
    agentModels: async () => ({}),
    harnessModels: async () => ({ ready: true, byHarness: {} }),
    listPipelines: async () => [] as Pipeline[],
    listAgentProfiles: async () => [] as AgentProfile[],
    listProjects: async () => projects,
    setPreference: async () => true,
    listCrews: async () => [],
    createTask: async (input: CreateTaskInput) => {
      createTaskCalls.push(input);
      return { id: "wizard-task-id", title: input.title } as unknown as Task;
    },
  } as unknown as AgetorClient;
  return { client, createTaskCalls };
}

const wizardLaunchFlags = [
  "--agent",
  "claude-code",
  "--model",
  DEFAULT_MODEL["claude-code"],
  "--mode",
  "auto",
  "--effort",
  "high",
  "--speed",
  "off",
];

function resetWizardScript(answers: ClackAnswer[]): void {
  clackQueue = answers;
  clackCalls.length = 0;
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("add wizard multi-repository (issue #291)", () => {
  const projects = [
    { path: "/src/frontend", name: "frontend" },
    { path: "/src/backend", name: "backend" },
  ];

  test.skipIf(AGETOR_WINDOWS_SKIP)("multi-select sends every repository, per-repo base refs, and forces worktree isolation", async () => {
    const { client } = makeWizardClient(projects);
    resetWizardScript([
      { kind: "text", value: "Multi wizard" },
      { kind: "text", value: "make the change" },
      { kind: "multiselect", value: ["/src/frontend", "/src/backend"] },
      { kind: "text", value: "" }, // frontend: default HEAD
      { kind: "text", value: "release" }, // backend: pinned
      { kind: "confirm", value: false },
    ]);

    const input = await wizard(client, parseAdd([...wizardLaunchFlags]), undefined);

    expect(clackCalls.map((c) => c.kind)).toEqual([
      "text",
      "text",
      "multiselect",
      "text",
      "text",
      "confirm",
    ]);
    expect(clackCalls[2]!.message).toContain("Repositories");
    expect(input!.repositories).toEqual([
      { path: "/src/frontend" },
      { path: "/src/backend", baseRef: "release" },
    ]);
    expect(input!.isolation).toBe("worktree");
    expect(input!.workdir).toBe("/src/frontend");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a single selection keeps the single-repository wire shape (no forced isolation)", async () => {
    const { client } = makeWizardClient(projects);
    resetWizardScript([
      { kind: "text", value: "Single wizard" },
      { kind: "text", value: "make the change" },
      { kind: "multiselect", value: ["/src/backend"] },
      { kind: "confirm", value: false },
    ]);

    const input = await wizard(client, parseAdd([...wizardLaunchFlags]), undefined);

    // Review S14: one pick is an ordinary task — no `repositories` entry, so
    // the server doesn't hold a plain folder to the git-repo check.
    expect(input!.repositories).toBeUndefined();
    expect(input!.isolation).toBeUndefined();
    expect(input!.workdir).toBe("/src/backend");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("--repo skips the picker and uses the flags' set", async () => {
    const { client } = makeWizardClient(projects);
    resetWizardScript([
      { kind: "text", value: "Flagged wizard" },
      { kind: "text", value: "make the change" },
      { kind: "confirm", value: false },
    ]);

    const input = await wizard(
      client,
      parseAdd([...wizardLaunchFlags, "--repo", "/src/frontend", "--repo", "/src/backend=main"]),
      undefined,
    );

    // No `multiselect` prompt — the flags are authoritative.
    expect(clackCalls.map((c) => c.kind)).toEqual(["text", "text", "confirm"]);
    expect(input!.repositories).toEqual([
      { path: "/src/frontend" },
      { path: "/src/backend", baseRef: "main" },
    ]);
    expect(input!.workdir).toBe("/src/frontend");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the per-repository base prompt names the --base-ref default, not HEAD (review N5)", async () => {
    const { client } = makeWizardClient(projects);
    resetWizardScript([
      { kind: "text", value: "Multi wizard" },
      { kind: "text", value: "make the change" },
      { kind: "multiselect", value: ["/src/frontend", "/src/backend"] },
      { kind: "text", value: "" },
      { kind: "text", value: "" },
      { kind: "confirm", value: false },
    ]);

    const input = await wizard(client, parseAdd([...wizardLaunchFlags, "--base-ref", "develop"]), undefined);

    const basePrompts = clackCalls.filter((c) => c.kind === "text" && (c.message ?? "").startsWith("Base ref for"));
    expect(basePrompts.map((c) => c.options)).toEqual(["default (develop)", "default (develop)"]);
    expect(input!.baseRef).toBe("develop");
    expect(input!.repositories).toEqual([{ path: "/src/frontend" }, { path: "/src/backend" }]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("without --base-ref the per-repository base prompt still says HEAD", async () => {
    const { client } = makeWizardClient(projects);
    resetWizardScript([
      { kind: "text", value: "Multi wizard" },
      { kind: "text", value: "make the change" },
      { kind: "multiselect", value: ["/src/frontend", "/src/backend"] },
      { kind: "text", value: "" },
      { kind: "text", value: "" },
      { kind: "confirm", value: false },
    ]);
    await wizard(client, parseAdd([...wizardLaunchFlags]), undefined);
    const basePrompts = clackCalls.filter((c) => c.kind === "text" && (c.message ?? "").startsWith("Base ref for"));
    expect(basePrompts.map((c) => c.options)).toEqual(["default (HEAD)", "default (HEAD)"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("picking two repositories under --isolation none is refused before the base prompts (review S15)", async () => {
    const { client } = makeWizardClient(projects);
    resetWizardScript([
      { kind: "text", value: "Multi wizard" },
      { kind: "text", value: "make the change" },
      { kind: "multiselect", value: ["/src/frontend", "/src/backend"] },
    ]);
    await expect(
      wizard(client, parseAdd([...wizardLaunchFlags, "--isolation", "none"]), undefined),
    ).rejects.toThrow("--isolation none cannot be used with two or more repositories");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an --issue matched against cwd keeps that repository first and can add more (review N5)", async () => {
    const issueDir = "/src/widgets";
    const { client } = makeWizardClient([{ path: issueDir, name: "widgets" }, ...projects]);
    resetWizardScript([
      { kind: "multiselect", value: ["/src/backend"] },
      { kind: "text", value: "" }, // widgets base
      { kind: "text", value: "" }, // backend base
      { kind: "confirm", value: false },
    ]);

    const o = parseAdd([...wizardLaunchFlags, "--title", "Issue task"]);
    o.workdir = issueDir; // what cmdAdd sets after matching the issue against cwd
    const input = await wizard(client, o, "issue prompt", { issueRepoDir: issueDir });

    const picker = clackCalls.find((c) => c.kind === "multiselect")!;
    expect(picker.message).toContain("widgets is always included");
    // The issue's own repository is not offered (it can't be dropped).
    expect((picker.options as Array<{ value: string }>).map((opt) => opt.value)).not.toContain(issueDir);
    expect(input!.repositories).toEqual([{ path: issueDir }, { path: "/src/backend" }]);
    expect(input!.workdir).toBe(issueDir);
    expect(input!.isolation).toBe("worktree");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an --issue wizard that adds nothing stays an ordinary single-repository task", async () => {
    const issueDir = "/src/widgets";
    const { client } = makeWizardClient([{ path: issueDir, name: "widgets" }, ...projects]);
    resetWizardScript([
      { kind: "multiselect", value: [] },
      { kind: "confirm", value: false },
    ]);
    const o = parseAdd([...wizardLaunchFlags, "--title", "Issue task"]);
    o.workdir = issueDir;
    const input = await wizard(client, o, "issue prompt", { issueRepoDir: issueDir });
    expect(input!.repositories).toBeUndefined();
    expect(input!.workdir).toBe(issueDir);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an --issue matched against an explicit --workdir skips the picker", async () => {
    const issueDir = "/src/widgets";
    const { client } = makeWizardClient([{ path: issueDir, name: "widgets" }, ...projects]);
    resetWizardScript([{ kind: "confirm", value: false }]);
    const o = parseAdd([...wizardLaunchFlags, "--title", "Issue task", "--workdir", issueDir]);
    // cmdAdd passes no issueRepoDir when --workdir named the project.
    const input = await wizard(client, o, "issue prompt", {});
    expect(clackCalls.map((c) => c.kind)).toEqual(["confirm"]);
    expect(input!.workdir).toBe(issueDir);
  });
});

// ── dynamic model catalog: the wizard offers what the CLI's catalog lists ──────

describe.skipIf(AGETOR_WINDOWS_SKIP)("add wizard — models, efforts and Speed the CLI's own catalog reports", () => {
  const catalog: Record<string, DiscoveredModel[]> = {
    "claude-code": [
      { id: "opus-6", label: "Opus 6", efforts: ["low", "turbo", "max"], fast: true },
      { id: "opus-5.5", label: "Opus 5.5", efforts: ["low", "medium", "high", "xhigh", "max"] },
    ],
    codex: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["low", "high"], fast: true, fastTier: "priority", cliDefault: true }],
  };

  function clientWith(models: Record<string, DiscoveredModel[]>) {
    const { client, createTaskCalls } = makeWizardClient([{ path: "/src/backend", name: "backend" }]);
    (client as unknown as { agentModels: () => Promise<Record<string, DiscoveredModel[]>> }).agentModels = async () => models;
    return { client, createTaskCalls };
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("a model only the CLI lists leads the Model picker, its own effort ladder (with the unknown level) follows, and Speed is offered", async () => {
    const { client } = clientWith(catalog);
    resetWizardScript([
      { kind: "text", value: "T" },
      { kind: "text", value: "P" },
      { kind: "select", value: "opus-6" }, // Model
      { kind: "select", value: "turbo" }, // Effort
      { kind: "select", value: "fast" }, // Speed
      { kind: "multiselect", value: ["/src/backend"] },
      { kind: "confirm", value: false },
    ]);
    const input = await wizard(client, parseAdd(["--agent", "claude-code", "--mode", "auto"]), undefined);
    const select = (message: string) => clackCalls.find((c) => c.kind === "select" && c.message === message)!;
    const modelRows = select("Model").options as { value: string; label: string }[];
    expect(modelRows[0]).toMatchObject({ value: "opus-6", label: "Opus 6" });
    expect(modelRows.map((r) => r.value)).toContain("mythos-5.2"); // curated-only rows still follow
    const effortRows = select("Effort").options as { value: string; label: string }[];
    expect(effortRows.map((r) => r.value)).toEqual(["max", "turbo", "low"]);
    expect(effortRows.find((r) => r.value === "turbo")?.label).toBe("Turbo");
    expect((select("Speed").options as { value: string }[]).map((r) => r.value)).toEqual(["off", "fast"]);
    expect(input).toMatchObject({ model: "opus-6", effort: "turbo", speed: "fast" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a hostile CLI label is escaped before it reaches the picker", async () => {
    const hostile: Record<string, DiscoveredModel[]> = {
      "claude-code": [{ id: "opus-6", label: "Opus\u001b[31m 6", description: "evil\u001b]0;pwned\u0007", efforts: ["high"] }],
    };
    const { client } = clientWith(hostile);
    resetWizardScript([
      { kind: "text", value: "T" },
      { kind: "text", value: "P" },
      { kind: "select", value: "opus-6" },
      { kind: "select", value: "high" },
      { kind: "multiselect", value: ["/src/backend"] },
      { kind: "confirm", value: false },
    ]);
    await wizard(client, parseAdd(["--agent", "claude-code", "--mode", "auto"]), undefined);
    const rows = clackCalls.find((c) => c.kind === "select" && c.message === "Model")!.options as { label: string; hint?: string }[];
    const row = rows.find((r) => r.label.includes("Opus"))!;
    expect(JSON.stringify(row)).not.toContain("\u001b");
    expect(JSON.stringify(row)).not.toContain("\u0007");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("codex: the Speed step appears from the discovered tier flag, and the CLI's default model is the picker's seed when the owner's pick is missing", async () => {
    const { client } = clientWith(catalog);
    (client as unknown as { listHarnesses: () => Promise<unknown> }).listHarnesses = async () => ({
      harnesses: [{ id: "codex", kind: "codex", label: "Codex", isBuiltin: true, home: null, bin: null, env: {}, enabled: true }],
      statuses: [],
    });
    resetWizardScript([
      { kind: "text", value: "T" },
      { kind: "text", value: "P" },
      { kind: "select", value: "gpt-6.2-sol" },
      { kind: "select", value: "high" },
      { kind: "select", value: "fast" },
      { kind: "multiselect", value: ["/src/backend"] },
      { kind: "confirm", value: false },
    ]);
    const input = await wizard(client, parseAdd(["--agent", "codex", "--mode", "auto"]), undefined);
    expect(clackCalls.some((c) => c.message === "Speed")).toBe(true);
    expect(input).toMatchObject({ model: "gpt-6.2-sol", speed: "fast" });
  });

  /** The built-in codex harness, enabled, with `model` remembered as `lastModel:codex`. */
  function rememberCodexModel(client: AgetorClient, model: string): void {
    (client as unknown as { listHarnesses: () => Promise<unknown> }).listHarnesses = async () => ({
      harnesses: [{ id: "codex", kind: "codex", label: "Codex", isBuiltin: true, home: null, bin: null, env: {}, enabled: true }],
      statuses: [],
    });
    (client as unknown as { getPreferences: () => Promise<Record<string, string>> }).getPreferences = async () => ({
      "lastModel:codex": model,
    });
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("codex: a remembered built-in model the trusted catalog lacks is not offered, and the Model picker starts on the default", async () => {
    const { client } = clientWith({
      codex: [
        { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", efforts: ["low", "high"] },
        { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", efforts: ["low", "high"], cliDefault: true },
      ],
    });
    rememberCodexModel(client, "gpt-5.6-sol");
    resetWizardScript([
      { kind: "text", value: "T" },
      { kind: "text", value: "P" },
      { kind: "select", value: "gpt-6.1-sol" }, // Model
      { kind: "select", value: "high" }, // Effort
      { kind: "multiselect", value: ["/src/backend"] },
      { kind: "confirm", value: false },
    ]);
    await wizard(client, parseAdd(["--agent", "codex", "--mode", "auto"]), undefined);
    const picker = clackCalls.find((c) => c.kind === "select" && c.message === "Model")!;
    expect(picker.initialValue).toBe("gpt-6.1-sol");
    const ids = (picker.options as { value: string }[]).map((r) => r.value);
    expect(ids).toEqual(expect.arrayContaining(["gpt-6.1-sol", "gpt-6.2-sol"]));
    expect(ids).not.toContain("gpt-5.6-sol");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("codex: with no catalog yet, a remembered built-in model still seeds the Model picker", async () => {
    const { client } = clientWith({});
    rememberCodexModel(client, "gpt-5.6-sol");
    resetWizardScript([
      { kind: "text", value: "T" },
      { kind: "text", value: "P" },
      { kind: "select", value: "gpt-5.6-sol" }, // Model
      { kind: "select", value: "high" }, // Effort
      { kind: "multiselect", value: ["/src/backend"] },
      { kind: "confirm", value: false },
    ]);
    const input = await wizard(client, parseAdd(["--agent", "codex", "--mode", "auto"]), undefined);
    const picker = clackCalls.find((c) => c.kind === "select" && c.message === "Model")!;
    expect(picker.initialValue).toBe("gpt-5.6-sol");
    expect((picker.options as { value: string }[]).map((r) => r.value)).toContain("gpt-5.6-sol");
    expect(input).toMatchObject({ model: "gpt-5.6-sol" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("non-interactive: --model opus-6 and an unknown --effort are accepted verbatim", async () => {
    reset();
    const { client, createTaskCalls } = makePlainClient();
    currentClient = client;
    await cmdAdd(["--title", "T", "--prompt", "P", "--agent", "claude-code", "--model", "opus-6", "--effort", "turbo"], flags());
    expect(createTaskCalls[0]).toMatchObject({ model: "opus-6", effort: "turbo" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("wizardSpeedChoices: claude and codex offer Fast only for a model whose row says so", () => {
    const rows = [
      { id: "a", label: "A", fast: true },
      { id: "b", label: "B" },
    ];
    expect(wizardSpeedChoices("claude-code", "a", "high", rows).map((o) => o.id)).toEqual(["off", "fast"]);
    expect(wizardSpeedChoices("claude-code", "b", "high", rows)).toEqual([]);
    expect(wizardSpeedChoices("codex", "a", "high", rows).map((o) => o.id)).toEqual(["off", "fast"]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("add antigravity: the default mode follows the account's sign-in class", () => {
  type SignIn = "google-account" | "api-key" | "enterprise";

  /** An Antigravity harness the way the core serializes it to the CLI: env VALUES redacted, class derived. */
  function antigravityRow(signIn: SignIn, id = "antigravity"): Harness {
    const env: Record<string, string> =
      signIn === "api-key" ? { GEMINI_API_KEY: "••••" } : signIn === "enterprise" ? { AGY_ADC_AUTH: "••••" } : {};
    return {
      id, kind: "antigravity", label: "Antigravity", isBuiltin: id === "antigravity",
      home: signIn === "google-account" ? null : "/h", bin: null, env, enabled: true, antigravitySignIn: signIn,
    } as unknown as Harness;
  }

  // `lastMode:antigravity` is shared by every account of the kind, so the
  // stored pick must not become another account's default.
  const classDefaults: Array<{ signIn: SignIn; expected: string; remembered: string }> = [
    { signIn: "google-account", expected: "auto", remembered: "plan" },
    { signIn: "api-key", expected: "yolo", remembered: "auto" },
    { signIn: "enterprise", expected: "yolo", remembered: "auto" },
  ];
  for (const { signIn, expected, remembered } of classDefaults) {
    test.skipIf(AGETOR_WINDOWS_SKIP)(`antigravity (${signIn}): the Mode picker offers all five modes with the account's class default '${expected}' preselected`, async () => {
      const { client, createTaskCalls } = makeWizardClient([{ path: "/src/backend", name: "backend" }]);
      Object.assign(client, {
        listHarnesses: async () => ({ harnesses: [antigravityRow(signIn)], statuses: [] }),
        getPreferences: async () => ({ "lastMode:antigravity": remembered }),
      });
      resetWizardScript([
        { kind: "text", value: "T" },
        { kind: "text", value: "P" },
        { kind: "select", value: "gemini-4-neon" },
        { kind: "select", value: expected }, // Mode
        { kind: "select", value: "high" },
        { kind: "multiselect", value: ["/src/backend"] },
        { kind: "confirm", value: false },
      ]);
      const input = await wizard(client, parseAdd(["--agent", "antigravity"]), undefined);
      const mode = clackCalls.find((c) => c.kind === "select" && c.message === "Mode")!;
      expect((mode.options as Array<{ value: string }>).map((o) => o.value).sort()).toEqual(
        ["ask", "askAll", "auto", "plan", "yolo"],
      );
      expect(mode.initialValue).toBe(expected);
      expect(input).toMatchObject({ agent: "antigravity", mode: expected });
      // The wizard returns the input; `cmdAdd` sends it.
      expect(createTaskCalls).toEqual([]);
    });
  }

  /** A client for the scripted path: `getHarness` answers from `rows`, 404 otherwise. */
  function scriptedClient(rows: Harness[], getHarnessError?: Error) {
    const createTaskCalls: CreateTaskInput[] = [];
    const startTaskCalls: string[] = [];
    const getHarnessCalls: string[] = [];
    const client = {
      getHarness: async (id: string) => {
        getHarnessCalls.push(id);
        if (getHarnessError) throw getHarnessError;
        const row = rows.find((h) => h.id === id);
        if (!row) throw new ApiError(404, { error: "not found" }, "not found");
        return row;
      },
      listCrews: async () => [],
      createTask: async (input: CreateTaskInput) => {
        createTaskCalls.push(input);
        return createdTask("agy-task-id", input);
      },
      startTask: async (id: string) => {
        startTaskCalls.push(id);
        return { runId: "run-1" };
      },
    } as unknown as AgetorClient;
    return { client, createTaskCalls, startTaskCalls, getHarnessCalls };
  }

  const scripted = (agent: string, ...extra: string[]) =>
    cmdAdd(["--title", "T", "--prompt", "P", "--agent", agent, ...extra], flags());

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: `--agent antigravity --start` creates in ready with the Google default and starts the task, with no local refusal", async () => {
    reset();
    const { client, createTaskCalls, startTaskCalls, getHarnessCalls } = scriptedClient([]);
    currentClient = client;

    await scripted("antigravity", "--start");

    expect(createTaskCalls).toHaveLength(1);
    expect(createTaskCalls[0]).toMatchObject({ agent: "antigravity", mode: "auto", column: "ready" });
    expect(startTaskCalls).toEqual(["agy-task-id"]);
    expect(outputs.join("\n")).toContain("▸ started");
    // The built-in row's id is its kind: nothing to look up.
    expect(getHarnessCalls).toEqual([]);
  });

  for (const { signIn, expected } of classDefaults) {
    test.skipIf(AGETOR_WINDOWS_SKIP)(`cmdAdd: a scripted add on a second antigravity account (${signIn}) with no --mode stores '${expected}'`, async () => {
      reset();
      const { client, createTaskCalls, getHarnessCalls } = scriptedClient([antigravityRow(signIn, "agy-second")]);
      currentClient = client;

      await scripted("agy-second");

      expect(getHarnessCalls).toEqual(["agy-second"]);
      expect(createTaskCalls).toHaveLength(1);
      expect(createTaskCalls[0]).toMatchObject({ agent: "agy-second", mode: expected });
    });
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: an explicit --mode on a second antigravity account is sent as is, without reading the harness", async () => {
    reset();
    const { client, createTaskCalls, getHarnessCalls } = scriptedClient([antigravityRow("enterprise", "agy-second")]);
    currentClient = client;

    await scripted("agy-second", "--mode", "plan");

    expect(createTaskCalls[0]!.mode).toBe("plan");
    expect(getHarnessCalls).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: an unknown harness id keeps the claude-code fallback and leaves the refusal to the core", async () => {
    reset();
    const { client, createTaskCalls } = scriptedClient([]);
    currentClient = client;

    await scripted("no-such-harness");

    expect(createTaskCalls[0]!.mode).toBe("auto");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cmdAdd: a harness read that fails for any other reason stops the add instead of guessing a mode", async () => {
    reset();
    const { client, createTaskCalls } = scriptedClient([], new ApiError(503, { error: "core busy" }, "core busy"));
    currentClient = client;

    await expect(scripted("agy-second")).rejects.toThrow("core busy");
    expect(createTaskCalls).toEqual([]);
  });
});
