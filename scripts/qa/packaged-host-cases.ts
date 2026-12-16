// The case flows of scripts/qa/packaged-host.ts: K6, K7, K8, K9, K12 and the terminal tab (docs/specs/session-survival.md "Kill tests",
// docs/plans/agent-host-claude-sdk.md T32). Each flow starts real tasks on the T24 stubs, does the step of the case, reopens, and compares
// with the expectations of packaged-host-lib.ts. The readings of the ambiguous definitions are in docs/qa/agent-host-qa.md.

import { spawn as nodeSpawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  Api, AppInstance, SourceInstance, Evidence, aliveRecorded, cleanupTasks, closedSnapshot, copyApp, createStubTask, installedHash,
  hostStopClocks, makeWorkspace, mergeRecorded, readAppFacts, readUpdateFacts, recordHostProcs, sleep, snapshotTask, startUpdateServer, toolOnPath, untilHost, untilSettled,
  waitUntil, type Instance, type RecordedProc, type TaskHandle, type Workspace,
} from "./packaged-host-harness.ts";
import { readStubLog } from "../../src/bun/fixtures/claude/index.ts";
import {
  CANARY_API_PORT, LOGIN_ITEM_LABELS, artifactRunDir, check, countAgentLaunches, evaluateCloseTime, evaluateContinuity, evaluateNoLeftovers, evaluateUpdate, formatResultLine, hostStopBudgetMs,
  formatSkip, resizeProbe, resolveTurnMs, skipReasonFor, sleepMarker, terminalOutputHas, terminalProbe, variantsFor, verdictOf, type CaseName, type CaseVariant,
  type ParsedArgs, type SkipFacts, type TaskSnapshot, type Verdict,
} from "./packaged-host-lib.ts";

/** How long nothing is attached before a case looks at the host and reopens: long enough for a missed settle to show. */
const CLOSED_WINDOW_MS = 5_000;

/** A step that turned out not to be possible on this machine, found only while running (the login item is unavailable, a tool is missing). Reported as SKIPPED. */
export class SkipError extends Error {}

export interface RunEnv {
  args: ParsedArgs;
  /** The folder the evidence folders are made in. */
  baseDir: string;
  platform: NodeJS.Platform;
  now: () => Date;
}

export interface Outcome {
  name: string;
  variant: string;
  verdict: Verdict;
  detail?: string;
  dir: string | null;
  /** A dry run: nothing ran, the step would. */
  planned?: boolean;
}

// -- the facts a skip decision needs --------------------------------------------------------------------------------------

export async function gatherFacts(env: RunEnv): Promise<SkipFacts> {
  const { args } = env;
  const port = args.port ?? CANARY_API_PORT;
  return {
    platform: env.platform,
    args,
    app: args.target === "packaged" ? readAppFacts(args.app, env.platform) : null,
    update: args.target === "packaged" ? readUpdateFacts(args.updateDir) : null,
    tools: { launchctl: env.platform === "darwin" && toolOnPath("launchctl") },
    portBusy: args.target === "packaged" ? await new Api(`http://127.0.0.1:${port}`, "").healthy() : false,
  };
}

// -- one run of one variant -------------------------------------------------------------------------------------------------

class Ctx {
  readonly tasks: TaskHandle[] = [];
  recorded: RecordedProc[] = [];
  bgEnabledByUs = false;
  readonly turnMs: number;
  /** Windows: an unrelated bun.exe this run started (K9), ended by its handle at the end. */
  unrelated: ChildProcess | null = null;

  constructor(
    readonly env: RunEnv,
    readonly ws: Workspace,
    readonly ev: Evidence,
    public inst: Instance,
  ) {
    this.turnMs = resolveTurnMs(env.args);
  }

  /** Create and start a stub task and wait until its host and agent are running. */
  async startTask(kind: "claude-code" | "codex", marker: string, title: string): Promise<TaskHandle> {
    const task = await createStubTask(this.inst, this.ws, { title, marker, kind });
    this.tasks.push(task);
    await untilHost(this.inst, task);
    if (kind === "claude-code") {
      // The host records its agent a moment before the stub has written its first line: a snapshot taken in between would count no launch.
      const wanted = this.tasks.filter((t) => t.kind === "claude-code").length;
      await waitUntil(() => (countAgentLaunches(readStubLog(this.ws.stubLog) as never) >= wanted ? true : null), 60_000, `the stub to log the launch of task ${task.id}`, 100);
    }
    this.recorded = mergeRecorded(this.recorded, recordHostProcs(this.inst.dataDir, new Set(this.tasks.map((t) => t.id))));
    return task;
  }

  snap(task: TaskHandle): Promise<TaskSnapshot> {
    return snapshotTask(this.inst, this.ws, task);
  }

  /** Quit-and-relaunch cases end with the run's end: wait for it, snapshot it. */
  async settle(task: TaskHandle): Promise<TaskSnapshot> {
    await this.ev.time(`settle-${task.id.slice(0, 6)}`, () => untilSettled(this.inst, task, this.turnMs + 120_000));
    await sleep(1_500); // a second settle or a second notification would show now
    return this.snap(task);
  }
}

async function enableBackground(c: Ctx): Promise<void> {
  const r = await c.inst.api.req<{ state: string; unavailableReason?: string; detail?: string; label: string | null }>("POST", "/background", undefined, 90_000);
  if (r.status !== 200) throw new Error(`POST /background answered ${r.status}: ${JSON.stringify(r.json)}`);
  if (r.json.state === "unavailable") throw new SkipError(`background mode is unavailable on this build: ${r.json.unavailableReason ?? "unknown reason"}${r.json.detail ? ` (${r.json.detail})` : ""}`);
  if (r.json.state === "needs-approval") throw new SkipError("the login item needs approval in System Settings > Login Items; this run never touches System Settings");
  c.bgEnabledByUs = true; // from here on, cleanup turns it off again
  const status = await waitUntil(async () => {
    const s = await c.inst.api.req<{ state: string; label: string | null; corePid: number | null; supervisorPid: number | null }>("GET", "/background?fresh=1");
    return ["running", "parked", "starting"].includes(s.json.state) ? s.json : null;
  }, 60_000, "background mode to be on", 500);
  c.inst.notifierMeasured = false; // the background core settles through the real notifier: a post there is not ours to count
  c.ev.note(`background mode on: state ${status.state}, label ${status.label}`);
}

async function disableBackground(c: Ctx): Promise<void> {
  if (!c.bgEnabledByUs) return;
  c.inst.useMasterToken();
  const r = await c.inst.api.req("DELETE", "/background", undefined, 60_000).catch((e) => ({ status: 0, json: String(e) }));
  c.ev.note(`background mode turned off again: ${r.status}`);
  c.bgEnabledByUs = false;
}

/** After the app quit with background mode on: the login item's core takes the port. Reads go with the CLI token from then on. */
async function waitBackgroundCore(c: Ctx): Promise<{ pid: number }> {
  const core = await c.ev.time("background-core-up", () =>
    waitUntil(async () => {
      const k = c.inst.core();
      if (k === null || k.launchedBy !== "login-item") return null;
      return (await c.inst.api.healthy()) ? k : null;
    }, 120_000, "the background core to serve on the port", 500),
  );
  c.inst.useCliToken();
  await waitUntil(async () => (await c.inst.api.req("GET", "/tasks", undefined, 60_000)).status === 200, 60_000, "the background core to finish booting", 500);
  c.ev.note(`the background core serves (pid ${core.pid})`);
  return { pid: core.pid };
}

// -- K6 -------------------------------------------------------------------------------------------------------------------------

/** Quit or Force Quit with a turn running, background mode on or off; the turn continues. */
async function k6(c: Ctx, v: CaseVariant): Promise<void> {
  const { inst, ev } = c;
  await ev.time("launch", () => inst.launch());
  if (v.background) await enableBackground(c);
  const task = await c.startTask("claude-code", sleepMarker(c.turnMs), `k6 ${v.label}`);
  const before = await c.snap(task);
  await ev.screenshot("running");
  await ev.time(v.quit === "force" ? "force-quit" : "quit", () => (v.quit === "force" ? inst.forceQuit() : inst.quitKeep()));
  await sleep(CLOSED_WINDOW_MS);
  const closed = closedSnapshot(inst, task);
  ev.addChecks([check("the app is gone", c.inst.launcherPid === null || !(await aliveLauncher(inst)), `launcher pid ${inst.launcherPid}`)]);
  if (v.background) {
    const bg = await waitBackgroundCore(c);
    ev.addChecks([check("background mode on: the login item's core serves while the app is closed", bg.pid > 0, `core pid ${bg.pid}`)]);
    const mid = await c.snap(task);
    ev.addChecks([check("background core: the run is still running", mid.runs[0]?.status === "running", `status ${mid.runs[0]?.status}`)]);
  } else {
    ev.addChecks([check("background mode off: no core answers while the app is closed", !(await inst.api.healthy()), `${inst.api.base}/health`)]);
  }
  await ev.screenshot("closed");
  await ev.time("reopen", () => inst.launch({ takeFromCore: v.background }));
  const after = await c.snap(task);
  await ev.screenshot("reopened");
  const final = await c.settle(task);
  ev.addChecks(evaluateContinuity({ label: `k6 ${v.label}`, before, closed, after, final, expect: "settles" }));
  await disableBackground(c);
}

async function aliveLauncher(inst: Instance): Promise<boolean> {
  const pid = inst.launcherPid;
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// -- K7 -------------------------------------------------------------------------------------------------------------------------

/** Stop the background core through launchd (`launchctl bootout` of the canary job); the host, in its own session, keeps the turn. macOS only. */
async function k7(c: Ctx): Promise<void> {
  const { inst, ev } = c;
  await ev.time("launch", () => inst.launch());
  await enableBackground(c);
  const status = (await inst.api.req<{ label: string | null }>("GET", "/background?fresh=1")).json;
  if (status.label !== LOGIN_ITEM_LABELS.canary) {
    throw new Error(`the login item's label is ${status.label}, not the canary's ${LOGIN_ITEM_LABELS.canary}: refusing to stop a job this run did not register`);
  }
  const task = await c.startTask("claude-code", sleepMarker(c.turnMs), "k7");
  const before = await c.snap(task);
  await ev.time("quit", () => inst.quitKeep());
  const bg = await waitBackgroundCore(c);
  const mid = await c.snap(task);
  ev.addChecks([check("background core: the run is running before launchd stops it", mid.runs[0]?.status === "running", `status ${mid.runs[0]?.status}`)]);
  await ev.screenshot("background-core");
  const uid = process.getuid?.() ?? 0;
  const stop = await ev.time("launchctl-bootout", async () => spawnSync("launchctl", ["bootout", `gui/${uid}/${LOGIN_ITEM_LABELS.canary}`], { encoding: "utf8", timeout: 60_000 }));
  ev.note(`launchctl bootout gui/${uid}/${LOGIN_ITEM_LABELS.canary}: exit ${stop.status} ${stop.stderr?.trim() ?? ""}`);
  await waitUntil(async () => !(await inst.api.healthy(400)) && !(await aliveCore(bg.pid)), 60_000, "launchd to stop the background core", 300);
  await sleep(CLOSED_WINDOW_MS);
  const closed = closedSnapshot(inst, task);
  ev.addChecks([check("launchd stopped the job (no core answers)", !(await inst.api.healthy(400)), `${inst.api.base}/health; exit of bootout ${stop.status}`)]);
  await ev.screenshot("job-stopped");
  await ev.time("reopen", () => inst.launch());
  const after = await c.snap(task);
  const final = await c.settle(task);
  ev.addChecks(evaluateContinuity({ label: "k7", before, closed, after, final, expect: "settles" }));
  await disableBackground(c);
}

async function aliveCore(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// -- K8 -------------------------------------------------------------------------------------------------------------------------

/**
 * Open the app while the background core has a running turn. Packaged: quit with background mode on, wait for the login item's core to hold the
 * turn, open the app, which takes the port over. Source (emulated): core A is asked to hand off with the same request the app sends, core B starts on the port.
 */
async function k8(c: Ctx, v: CaseVariant): Promise<void> {
  const { inst, ev } = c;
  await ev.time("launch", () => inst.launch());
  if (v.background) await enableBackground(c);
  const task = await c.startTask("claude-code", sleepMarker(c.turnMs), "k8");
  const before = await c.snap(task);
  let closed: ReturnType<typeof closedSnapshot>;
  if (v.background) {
    await ev.time("quit", () => inst.quitKeep());
    await waitBackgroundCore(c);
    const mid = await c.snap(task);
    ev.addChecks([check("background core: holds the running turn", mid.runs[0]?.status === "running", `status ${mid.runs[0]?.status}`)]);
    closed = closedSnapshot(inst, task);
    await ev.screenshot("background-core");
    await ev.time("handover", () => inst.launch({ takeFromCore: true }));
    const k = inst.core();
    ev.addChecks([check("the app owns the port after the handover", k !== null && k.launchedBy === null && k.kind === "app", `creds ${JSON.stringify(k && { pid: k.pid, kind: k.kind, launchedBy: k.launchedBy })}`)]);
    const bgState = (await inst.api.req<{ state: string }>("GET", "/background?fresh=1")).json.state;
    ev.addChecks([check("the background core parks behind the app", bgState === "parked", `background state ${bgState}`)]);
  } else {
    const t0 = Date.now();
    await inst.api.req("POST", "/daemon/shutdown", { mode: "handoff" }, 5_000).catch(() => undefined);
    await inst.waitGone(20_000, "core A after the handoff request");
    ev.timings.handoff = Date.now() - t0;
    closed = closedSnapshot(inst, task);
    ev.note("core A handed off; starting core B on the same data folder and port");
    await ev.time("handover", () => inst.launch());
  }
  const after = await c.snap(task);
  await ev.screenshot("after-handover");
  const final = await c.settle(task);
  ev.addChecks(evaluateContinuity({ label: `k8 ${v.label}`, before, closed, after, final, expect: "settles" }));
  await disableBackground(c);
}

// -- K9 -------------------------------------------------------------------------------------------------------------------------

/** Update the app from canary build A to canary build B mid-turn, through a local web server; the new core reads the old host. */
async function k9(c: Ctx, v: CaseVariant, appPath: string): Promise<void> {
  const { inst, ev, env } = c;
  const args = env.args;
  const hashExpected = readUpdateFacts(args.updateDir)?.hash;
  if (!hashExpected) throw new Error("the update folder holds no hash (checked before; the folder changed)");
  const server = startUpdateServer(args.updateDir!, args.updatePort);
  try {
    ev.note(`update server on http://127.0.0.1:${args.updatePort} serving ${args.updateDir}`);
    if (args.unrelatedBun ?? env.platform === "win32") {
      c.unrelated = nodeSpawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      ev.note(`an unrelated bun process runs during the update (pid ${c.unrelated.pid}, started by this run)`);
    }
    await ev.time("launch-a", () => inst.launch());
    if (v.background) await enableBackground(c);
    const task = await c.startTask("claude-code", sleepMarker(c.turnMs), "k9 claude");
    const codex = args.codexTask ? await c.startTask("codex", "__stub_hang__", "k9 codex") : null;
    const before = await c.snap(task);
    const codexBefore = codex ? await c.snap(codex) : null;
    const hashBefore = installedHash(appPath, env.platform);
    const corePidBefore = inst.core()?.pid ?? null;
    await ev.screenshot("build-a-running");

    await inst.api.req("POST", "/updates/check", undefined, 120_000);
    const ready = await ev.time("download", () =>
      waitUntil(async () => {
        const s = (await inst.api.req<{ status: string; error: string | null; version: string | null }>("GET", "/updates/status")).json;
        if (s.status === "error") throw new Error(`the update failed: ${s.error}`);
        return s.status === "ready" ? s : null;
      }, 300_000, "the update to download and be ready", 1_000),
    );
    ev.note(`update ready (version ${ready.version}); requests so far: ${server.requests.join(", ")}`);
    const oldLauncher = inst.launcherPid;
    const apply = await inst.api.req("POST", "/updates/apply", undefined, 30_000);
    ev.addChecks([check("the app accepted the update", apply.status === 200, `POST /updates/apply answered ${apply.status}`)]);
    const t0 = Date.now();
    if (oldLauncher !== null) await waitUntil(async () => !(await aliveCore(oldLauncher)), 300_000, "the old app to exit", 500);
    // The relaunched app is not ours: it does not know our token (it is not in its environment), so reads go with the CLI token from the creds file.
    const newCore = await waitUntil(async () => {
      const k = inst.core();
      return k !== null && k.pid !== corePidBefore && (await aliveCore(k.pid)) && (await inst.api.healthy()) ? k : null;
    }, 600_000, "the updated app to serve", 1_000);
    inst.useCliToken();
    inst.notifierMeasured = false;
    await waitUntil(async () => (await inst.api.req("GET", "/tasks", undefined, 60_000)).status === 200, 120_000, "the updated core to finish booting", 1_000);
    ev.timings.update = Date.now() - t0;
    await ev.screenshot("build-b-running");
    ev.addChecks(evaluateUpdate({ hashBefore, hashAfter: installedHash(appPath, env.platform), hashExpected, corePidBefore, corePidAfter: newCore.pid }));
    ev.note(`update server saw: ${server.requests.join(", ")}`);
    const closed = { hostPid: before.hostPid, agentPid: before.agentPid, hostAlive: before.hostPid !== null && (await aliveCore(before.hostPid)), agentAlive: before.agentPid !== null && (await aliveCore(before.agentPid)) };
    const after = await c.snap(task);
    const final = await c.settle(task);
    ev.addChecks(evaluateContinuity({ label: `k9 ${v.label}`, before, closed, after, final, expect: "settles" }));
    if (codex && codexBefore) {
      const codexAfter = await c.snap(codex);
      ev.addChecks(evaluateContinuity({ label: "k9 codex", before: codexBefore, closed: null, after: codexAfter, final: null, expect: "keeps-running" }));
    }
    if (c.bgEnabledByUs) await disableBackground(c);
  } finally {
    await server.stop();
    writeFileSync(path.join(ev.logs, "update-server-requests.log"), `${server.requests.join("\n")}\n`);
    if (c.unrelated?.pid !== undefined) {
      try {
        c.unrelated.kill("SIGKILL");
      } catch {
        /* gone */
      }
    }
  }
}

// -- K12 ------------------------------------------------------------------------------------------------------------------------

/** Stop all tasks and quit with ten tasks running: the app closes promptly, and no host or agent is left behind. */
async function k12(c: Ctx): Promise<void> {
  const { inst, ev, env } = c;
  const n = env.args.tasks;
  await ev.time("launch", () => inst.launch());
  for (let i = 0; i < n; i += 1) await c.startTask("claude-code", "__stub_hang__", `k12 task ${i + 1}`);
  ev.note(`${n} tasks are running, each on its own host (${c.recorded.filter((r) => r.role === "host").length} hosts, ${c.recorded.filter((r) => r.role === "agent").length} agents recorded)`);
  await ev.screenshot("ten-running");
  const recorded = c.recorded;
  const t0 = Date.now();
  await ev.time("stop-all-and-quit", () => inst.stopAllAndQuit(c.tasks.map((t) => t.id)));
  const elapsed = Date.now() - t0;
  ev.addChecks(evaluateCloseTime("k12", elapsed, env.args.closeLimitMs));
  // Stop all sends `stop` to every host and leaves without waiting for them to exit; each host then ends its agent on its own
  // clocks (the agent gets `stdinCloseGraceMs` to leave after the session closes, then a verified SIGTERM/SIGKILL). Whatever is
  // still running once that budget is spent has been left behind.
  const budget = hostStopBudgetMs(hostStopClocks(inst.kind));
  const goneBy = Date.now() + budget;
  let left = await aliveRecorded(recorded);
  while (left.length > 0 && Date.now() < goneBy) {
    await sleep(250);
    left = await aliveRecorded(recorded);
  }
  ev.note(left.length === 0
    ? `every host and agent was gone ${Date.now() - t0 - elapsed} ms after the core (a stopped host may take up to ${budget} ms)`
    : `${left.length} recorded process(es) still ran ${budget} ms after the core was gone`);
  ev.addChecks(evaluateNoLeftovers("k12", left));
  await ev.screenshot("closed");
  // Reopen: every run the stop ended is settled, none is still `running`.
  await ev.time("reopen", () => inst.launch());
  const stale: string[] = [];
  for (const t of c.tasks) {
    const runs = (await inst.api.req<Array<{ id: string; status: string }>>("GET", `/tasks/${t.id}/runs`)).json;
    if (Array.isArray(runs) && runs.some((r) => r.status === "running")) stale.push(t.id);
  }
  ev.addChecks([check("after reopening no run is still running", stale.length === 0, stale.length === 0 ? `${c.tasks.length} tasks checked` : `still running: ${stale.join(", ")}`)]);
}

// -- the terminal tab ------------------------------------------------------------------------------------------------------------

interface OpenTab {
  id: string;
  ws: WebSocket;
  chunks: string[];
  closed: Promise<void>;
}

async function openTab(inst: Instance, taskId: string): Promise<OpenTab> {
  const made = await inst.api.req<{ id: string }>("POST", `/tasks/${taskId}/terminals`, {});
  if (made.status !== 201) throw new Error(`POST /tasks/${taskId}/terminals answered ${made.status}: ${JSON.stringify(made.json)}`);
  const id = made.json.id;
  const ticket = await inst.api.req<{ ticket: string }>("POST", `/terminals/${id}/ws-ticket`);
  if (ticket.status !== 201) throw new Error(`POST /terminals/${id}/ws-ticket answered ${ticket.status}`);
  const ws = new WebSocket(`ws://127.0.0.1:${inst.port}/terminals/${id}/ws?ticket=${ticket.json.ticket}`);
  ws.binaryType = "arraybuffer";
  const chunks: string[] = [];
  const decoder = new TextDecoder();
  const closed = new Promise<void>((resolve) => {
    ws.addEventListener("close", () => resolve());
  });
  ws.addEventListener("message", (e) => {
    const d = e.data as unknown;
    chunks.push(typeof d === "string" ? d : decoder.decode(d as ArrayBuffer));
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error(`the terminal socket of ${id} refused the upgrade`)));
  });
  return { id, ws, chunks, closed };
}

async function typeAndExpect(tab: OpenTab, input: string, expect: string, what: string): Promise<boolean> {
  tab.ws.send(new TextEncoder().encode(input));
  try {
    await waitUntil(() => terminalOutputHas(tab.chunks, expect), 30_000, what, 100);
    return true;
  } catch {
    return false;
  }
}

/** An in-app terminal tab beside a running turn: type, resize, close one tab, quit with another open, reopen. The turn is not touched by any of it. */
async function terminal(c: Ctx): Promise<void> {
  const { inst, ev, env } = c;
  await ev.time("launch", () => inst.launch());
  const task = await c.startTask("claude-code", sleepMarker(c.turnMs), "terminal");
  const before = await c.snap(task);
  const tab = await ev.time("open-tab", () => openTab(inst, task.id));
  const probe = terminalProbe(env.platform);
  const echoed = await typeAndExpect(tab, probe.input, probe.expect, `the shell to print ${probe.expect}`);
  ev.addChecks([check("the tab's shell ran a typed command", echoed, `expected ${probe.expect} in the output`)]);
  tab.ws.send(JSON.stringify({ t: "resize", cols: 100, rows: 30 }));
  const rp = resizeProbe(env.platform, 100, 30);
  if (rp) {
    const resized = await typeAndExpect(tab, rp.input, rp.expect, `stty size to print ${rp.expect}`);
    ev.addChecks([check("the tab resizes", resized, `expected "${rp.expect}" from stty size`)]);
  } else {
    ev.note("resize: sent, not measured on Windows (no stty)");
  }
  const second = await openTab(inst, task.id);
  const listed = (await inst.api.req<Array<{ id: string }>>("GET", `/tasks/${task.id}/terminals`)).json;
  ev.addChecks([check("two tabs are listed", Array.isArray(listed) && listed.length === 2, `${Array.isArray(listed) ? listed.length : "?"} listed`)]);
  const del = await inst.api.req("DELETE", `/terminals/${second.id}`);
  await Promise.race([second.closed, sleep(10_000)]);
  const listed2 = (await inst.api.req<Array<{ id: string }>>("GET", `/tasks/${task.id}/terminals`)).json;
  ev.addChecks([check("closing a tab removes only that tab", del.status === 204 && Array.isArray(listed2) && listed2.length === 1 && listed2[0]!.id === tab.id, `DELETE ${del.status}, ${Array.isArray(listed2) ? listed2.length : "?"} listed`)]);
  const mid = closedSnapshot(inst, task);
  ev.addChecks([check("the turn's host and agent are untouched by the tabs", mid.hostAlive && mid.agentAlive, `host ${mid.hostPid}, agent ${mid.agentPid}`)]);
  await ev.screenshot("tab-open");
  // Quit with the tab open: the shell belongs to the core and goes with it; the agent does not.
  await ev.time("quit", () => inst.quitKeep());
  await sleep(CLOSED_WINDOW_MS);
  const closed = closedSnapshot(inst, task);
  await ev.time("reopen", () => inst.launch());
  const tabs = (await inst.api.req<Array<{ id: string }>>("GET", `/tasks/${task.id}/terminals`)).json;
  ev.addChecks([check("no tab survives the quit (a tab is the core's own child)", Array.isArray(tabs) && tabs.length === 0, `${Array.isArray(tabs) ? tabs.length : "?"} listed`)]);
  const after = await c.snap(task);
  const final = await c.settle(task);
  ev.addChecks(evaluateContinuity({ label: "terminal", before, closed, after, final, expect: "settles" }));
}

// -- running a variant ---------------------------------------------------------------------------------------------------------

/** Windows: the installer zip is extracted and its console installer run, the way scripts/windows-installer-gui.cs does, without starting the app. Returns the launcher. */
function installWindowsZip(zip: string, ws: Workspace, ev: Evidence): string {
  const x = path.join(ws.root, "installer");
  mkdirSync(x, { recursive: true });
  const untar = spawnSync("tar", ["-xf", zip, "-C", x], { encoding: "utf8" });
  if (untar.status !== 0) throw new Error(`extracting ${zip} failed: ${untar.stderr}`);
  const inner = path.join(x, ".installer", "Agetor-Setup-console.exe");
  const meta = path.join(x, ".installer", "Agetor-Setup.metadata.json");
  const archive = path.join(x, ".installer", "Agetor-Setup.tar.zst");
  for (const f of [inner, meta, archive]) if (!existsSync(f)) throw new Error(`${zip} is incomplete: no ${path.relative(x, f)}`);
  const work = path.join(ws.root, "installer-run");
  mkdirSync(path.join(work, ".installer"), { recursive: true });
  copyFileSync(inner, path.join(work, "Agetor-Setup.exe"));
  copyFileSync(archive, path.join(work, ".installer", "Agetor-Setup.tar.zst"));
  copyFileSync(meta, path.join(work, ".installer", "Agetor-Setup.metadata.json"));
  const run = spawnSync(path.join(work, "Agetor-Setup.exe"), [], { cwd: work, encoding: "utf8", timeout: 600_000 });
  ev.note(`installer exit ${run.status}`);
  if (run.status !== 0) throw new Error(`the installer exited ${run.status}: ${run.stderr || run.stdout}`);
  const m = JSON.parse(readFileSync(meta, "utf8")) as { identifier?: string; channel?: string };
  const local = process.env.LOCALAPPDATA ?? path.join(homedir(), "AppData", "Local");
  const launcher = path.join(local, m.identifier ?? "sh.alamops.agetor", m.channel ?? "canary", "app", "bin", "launcher.exe");
  if (!existsSync(launcher)) throw new Error(`installed, but no launcher at ${launcher}`);
  return launcher;
}

function copyEvidenceFiles(c: Ctx): void {
  const { ev, ws, inst } = c;
  ev.copyIn(ws.stubLog, "claude-stub.log");
  ev.copyIn(ws.notifierLog, "notifier.log");
  ev.copyIn(ws.oneshotLog, "oneshot-stub.log");
  ev.tailIn(path.join(inst.dataDir, "daemon.log"), "daemon.log.tail");
  ev.tailIn(path.join(inst.dataDir, "logs", "core.log"), "core.log.tail");
  for (const t of c.tasks) {
    try {
      const hostsDir = path.join(inst.dataDir, "hosts");
      for (const f of readdirSync(hostsDir)) {
        if (!f.endsWith(".log") && !f.endsWith(".json")) continue;
        // Only a host that names one of this run's tasks (its log may hold a transcript): the state file says which.
        const id = f.slice(0, 12);
        const state = path.join(hostsDir, `${id}.json`);
        if (existsSync(state) && readFileSync(state, "utf8").includes(t.id)) ev.copyIn(path.join(hostsDir, f), `host-${f}`);
      }
    } catch {
      /* the folder is gone: the hosts were stopped */
    }
  }
}

async function runVariant(env: RunEnv, name: CaseName, v: CaseVariant): Promise<Outcome> {
  const dir = artifactRunDir(env.baseDir, name, env.platform, env.now(), v.label);
  const ev = new Evidence(dir, env.args.target);
  const ws = makeWorkspace();
  const label = v.label === "" ? name : `${name} [${v.label}]`;
  console.log(`\n== ${label} (${env.args.target}) -> ${dir}`);
  let inst: Instance | null = null;
  let ctx: Ctx | null = null;
  let verdict: Verdict = "FAIL";
  let detail: string | undefined;
  try {
    const wantsCodex = name === "k9" && env.args.codexTask;
    const opts = { args: env.args, ws, ev, codex: wantsCodex };
    let appPath = env.args.app ?? "";
    if (env.args.target === "source") inst = await SourceInstance.create(opts);
    else {
      let executable: string;
      if (env.platform === "win32" && appPath.toLowerCase().endsWith(".zip")) {
        executable = installWindowsZip(appPath, ws, ev);
        appPath = executable;
      } else if (env.platform === "darwin") {
        // K9 replaces the bundle in place: it runs from a copy, never from the build the caller handed in.
        if (name === "k9") {
          const copy = path.join(ws.root, "apps", path.basename(appPath));
          ev.note(`copying ${appPath} to ${copy} (the update replaces the copy)`);
          copyApp(appPath, copy);
          appPath = copy;
        }
        executable = path.join(appPath, "Contents", "MacOS", "launcher");
      } else {
        executable = appPath.toLowerCase().endsWith(".exe") ? appPath : path.join(appPath, "bin", "launcher.exe");
      }
      if (!existsSync(executable)) throw new SkipError(`no launcher at ${executable}`);
      inst = await AppInstance.create(opts, executable);
      if (v.background) inst.notifierMeasured = false;
    }
    ctx = new Ctx(env, ws, ev, inst);
    switch (name) {
      case "k6": await k6(ctx, v); break;
      case "k7": await k7(ctx); break;
      case "k8": await k8(ctx, v); break;
      case "k9": await k9(ctx, v, appPath); break;
      case "k12": await k12(ctx); break;
      case "terminal": await terminal(ctx); break;
    }
    verdict = "PASS";
  } catch (e) {
    if (e instanceof SkipError) {
      verdict = "SKIPPED";
      detail = e.message;
    } else {
      verdict = "FAIL";
      detail = (e as Error).message;
      ev.checks.push(check("the case ran to its end", false, detail));
      console.log(`  FAIL ${detail}`);
    }
  } finally {
    if (inst !== null && ctx !== null) {
      try {
        if (ctx.bgEnabledByUs && (await inst.api.healthy())) await disableBackground(ctx);
        const leftovers = await cleanupTasks(inst, ctx.tasks, ctx.recorded, ev);
        if (ctx.tasks.length > 0) ev.addChecks(evaluateNoLeftovers("cleanup", leftovers));
      } catch (e) {
        ev.note(`cleanup failed: ${(e as Error).message}`);
      }
      copyEvidenceFiles(ctx);
      await inst.dispose().catch(() => undefined);
    }
    if (ctx?.unrelated?.pid !== undefined) {
      try {
        ctx.unrelated.kill("SIGKILL");
      } catch {
        /* gone */
      }
    }
  }
  if (verdict === "PASS" && verdictOf(ev.checks) !== "PASS") {
    verdict = "FAIL";
    detail = `${ev.checks.filter((c) => !c.ok).length} check(s) failed`;
  }
  if (!env.args.keep) {
    try {
      rmSync(ws.root, { recursive: true, force: true });
    } catch {
      /* the work folder is temporary */
    }
  } else ev.note(`work folder kept: ${ws.root}`);
  ev.finish(verdict, detail);
  const outcome: Outcome = { name, variant: v.label, verdict, ...(detail !== undefined ? { detail } : {}), dir };
  console.log(formatResultLine(outcome));
  return outcome;
}

// -- running a case ------------------------------------------------------------------------------------------------------------------

const PLAN: Record<CaseName, string> = {
  k6: "start a task on the Claude stub, quit or Force Quit the app, look at the host while nothing is attached, reopen, compare the run",
  k7: "enable background mode, start a task, quit, wait for the login item's core, `launchctl bootout` its job, look at the host, reopen, compare",
  k8: "start a task, quit so the background core holds it, open the app so it takes the port over, compare the run (source target: core A hands off, core B starts)",
  k9: "serve build B's update artifacts locally, run build A with a task, check for and apply the update, compare the run on the new core and the old host",
  k12: "start ten tasks, Stop all and quit, time the close, look for host or agent processes left behind, reopen and check no run still runs",
  terminal: "start a task, open a terminal tab and type, resize, close a tab, quit with a tab open, reopen, compare the run",
};

/** Runs (or, with --dry-run, plans) every variant of a case. A variant that cannot run here says why and is reported, never dropped. */
export async function runCase(env: RunEnv, name: CaseName): Promise<Outcome[]> {
  const facts = await gatherFacts(env);
  const out: Outcome[] = [];
  for (const v of variantsFor(name, env.args, env.platform)) {
    const reason = skipReasonFor(name, facts, { background: v.background });
    if (reason !== null) {
      console.log(formatSkip(name, reason, v.label || undefined));
      let dir: string | null = null;
      if (!env.args.dryRun) {
        dir = artifactRunDir(env.baseDir, name, env.platform, env.now(), v.label);
        const ev = new Evidence(dir, env.args.target);
        ev.finish("SKIPPED", reason);
      }
      out.push({ name, variant: v.label, verdict: "SKIPPED", detail: reason, dir });
      continue;
    }
    if (env.args.dryRun) {
      console.log(`WOULD RUN: ${name}${v.label ? ` [${v.label}]` : ""} (${env.args.target}): ${PLAN[name]}`);
      out.push({ name, variant: v.label, verdict: "PASS", detail: "dry run: would run", dir: null, planned: true });
      continue;
    }
    out.push(await runVariant(env, name, v));
  }
  return out;
}
