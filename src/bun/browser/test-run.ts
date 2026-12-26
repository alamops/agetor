// The end-to-end tests a project has with the e2e framework: finding them,
// running them in a browser the user can watch, and what came of them
// (docs/architecture/browser.md#tests-of-the-project).

import { randomBytes } from "node:crypto";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { type LastWebTestRun, type TaskWebTests, testTitleOf, type WebTestAsk, type WebTestResult, type WebTestRun, type WebTestSuite } from "../../shared/web-tests.ts";
import { posterOf } from "../../shared/browser-tools.ts";
import type { Task } from "../../shared/types.ts";
import { readFileBytes } from "../core-file-read.ts";
import { childEnv, coreSpawn } from "../core-spawn.ts";
import { dataDir } from "../db-path.ts";
import { taskDirExists, taskDirIsSymlink } from "../task-dir-fs.ts";
import { shotsFolder } from "./agent-access.ts";
import { type Chrome, startChrome } from "./chrome.ts";
import { findBrowser } from "./find.ts";
import type { LivePage, PageView } from "./page.ts";
import { Recorder, type Video } from "./recorder.ts";
import { openTestAddress } from "./test-line.ts";
import { doneLine, readReport, type Reported } from "./test-report.ts";
import { openTestTab } from "./tabs.ts";

/** Something the user or an agent has to change first. */
export class TestsError extends Error {}

// ── which there are ─────────────────────────────────────────────────────────

const FOUND_MS = 5000;
const found = new Map<string, { at: number; suites: Promise<WebTestSuite[]> }>();

/** The folders of the task's repositories, by the name each has in the task's folder. None before it has its worktree. */
function foldersOf(task: Task): { name: string; dir: string }[] {
  if (task.multiRepo) return (task.repositories ?? []).flatMap((r) => (r.worktreePath ? [{ name: `${r.name}/`, dir: r.worktreePath }] : []));
  const dir = task.isolation === "worktree" ? task.worktreePath : task.workdir;
  return dir ? [{ name: "", dir }] : [];
}

/** What git says, or nothing where there is no repository. */
async function git(dir: string, args: string[]): Promise<string> {
  try {
    const proc = coreSpawn(["git", ...args], { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const text = await new Response(proc.stdout as ReadableStream).text();
    await proc.exited;
    return text;
  } catch {
    return "";
  }
}

const CONFIGS = ["ts", "mts", "js", "mjs"].map((x) => `:(glob)**/e2e.config.${x}`);
const TESTS = ["ts", "tsx", "mts", "js", "jsx", "mjs"].map((x) => `:(glob)**/*.e2e.${x}`);
const A_TEST = "^[[:space:]]*(test|it)([[:space:]]*\\.[[:space:]]*[a-zA-Z]+)*[[:space:]]*\\(";

/** Read from the files, not by running them: the user may only be looking. */
async function suitesIn(name: string, dir: string): Promise<WebTestSuite[]> {
  const configs = (await git(dir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...CONFIGS])).split("\0").filter(Boolean);
  if (configs.length === 0) return [];
  const suites = [...new Set(configs)].sort().map((config): WebTestSuite & { below: string } => ({ config: name + config, tests: [], below: config.slice(0, config.lastIndexOf("/") + 1) }));
  const lines = (await git(dir, ["grep", "--untracked", "-I", "-n", "-z", "--no-color", "-E", "-e", A_TEST, "--", ...TESTS])).split("\n");
  for (const line of lines) {
    const [file, at, text] = line.split("\0");
    const title = text && testTitleOf(text);
    if (!file || !title) continue;
    // The config nearest to it.
    const suite = suites.filter((s) => file.startsWith(s.below)).sort((a, b) => b.below.length - a.below.length)[0];
    suite?.tests.push({ file: name + file, line: Number(at), title });
  }
  return suites.map(({ config, tests }) => ({ config, tests }));
}

export function suitesOf(task: Task): Promise<WebTestSuite[]> {
  const known = found.get(task.id);
  if (known && Date.now() - known.at < FOUND_MS) return known.suites;
  // It runs on Linux and macOS.
  const suites = process.platform === "win32" ? Promise.resolve([]) : Promise.all(foldersOf(task).map(({ name, dir }) => suitesIn(name, dir))).then((all) => all.flat());
  found.set(task.id, { at: Date.now(), suites });
  suites.catch(() => found.delete(task.id));
  if (found.size > 200) for (const [id, { at }] of found) if (Date.now() - at > FOUND_MS) found.delete(id);
  return suites;
}

// ── what came of them ───────────────────────────────────────────────────────

interface Kept {
  results: WebTestResult[];
  last: LastWebTestRun | null;
}

const keptIn = (taskId: string): string => path.join(shotsFolder(taskId), "tests.json");

async function kept(taskId: string): Promise<Kept> {
  try {
    const k = (await Bun.file(keptIn(taskId)).json()) as Kept;
    if (Array.isArray(k.results)) return { results: k.results, last: k.last ?? null };
  } catch {
    /* none yet */
  }
  return { results: [], last: null };
}

async function keep(taskId: string, k: Kept): Promise<void> {
  const folder = shotsFolder(taskId);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const file = `${keptIn(taskId)}.new`;
  await Bun.write(file, JSON.stringify(k), { mode: 0o600 });
  await rename(file, keptIn(taskId));
  // The pictures and videos of results that newer ones replaced.
  const used = new Set(k.results.flatMap((r) => [r.picture?.path, r.video?.path, r.video && posterOf(r.video.path)]).map((p) => p && path.basename(p)));
  for (const name of await readdir(folder)) if (name.startsWith("test-") && !used.has(name)) await rm(path.join(folder, name), { force: true });
}

export async function testsOf(task: Task): Promise<TaskWebTests> {
  const [suites, { results, last }] = await Promise.all([suitesOf(task), kept(task.id)]);
  return { suites, results, last, running: live.get(task.id)?.run ?? null };
}

// ── a run ───────────────────────────────────────────────────────────────────

interface Live {
  run: WebTestRun;
  stop(): void;
  stopped: boolean;
  /** Its task is gone, and nothing is to be kept. */
  dropped: boolean;
  over: Promise<void>;
}

const live = new Map<string, Live>();

/** It ends its own programs when it is asked. One that doesn't is ended after this long. */
const STOP_MS = 10_000;

/** Node puts this in front of what `e2e` loads: a config that starts Chromium gets the one that is already there. Nothing in the
 *  project is changed, and a config that names another browser or its own address keeps it. */
const HOOK = `import * as nodeModule from "node:module";
const at = process.env.AGETOR_TEST_BROWSER;
const MARK = "?agetor";
if (at) nodeModule.registerHooks?.({
  resolve(name, context, next) {
    const got = next(name, context);
    return name === "@e2e-dev/web" && !context.parentURL?.endsWith(MARK) ? { ...got, url: got.url + MARK, format: "module", shortCircuit: true } : got;
  },
  load(url, context, next) {
    if (!url.endsWith(MARK)) return next(url, context);
    const real = JSON.stringify(url.slice(0, -MARK.length));
    const source = \`export * from \${real};
import { web as own } from \${real};
export const web = (options = {}) => {
  const { browser = "chromium", chromiumSandbox, ...rest } = options;
  return browser !== "chromium" || rest.connect ? own(options) : own({ ...rest, connect: { cdpEndpoint: () => \${JSON.stringify(at)} } });
};\`;
    return { format: "module", shortCircuit: true, source };
  },
});
`;

const noVideo = (e: Error): null => (console.warn(`[agetor:tests] a video could not be made: ${e.message}`), null);

/** The video of one page of a test. */
class Film {
  readonly from = Date.now();
  #newest: [jpeg: string, view: PageView] | null = null;
  #making: Promise<Recorder | null> | null = null;
  #recorder: Recorder | null = null;

  constructor(readonly page: LivePage, readonly chrome: Chrome) {}

  picture = (jpeg: string, view: PageView): void => {
    this.#newest = [jpeg, view];
    if (this.#recorder) return this.#recorder.frame(jpeg, view);
    this.#making ??= Recorder.start(this.chrome, view).then((r) => {
      r.always();
      r.frame(...this.#newest!);
      return (this.#recorder = r);
    }).catch(noVideo);
  };

  mouse({ type, x, y }: { type: string; x: number; y: number }): void {
    if (type === "mouseMoved" || type === "mousePressed") this.#recorder?.moveTo(x, y);
    if (type === "mousePressed") this.#recorder?.press();
  }

  #over: Promise<Video | null> | null = null;
  end(): Promise<Video | null> {
    const making = this.#making;
    return (this.#over ??= (async () => (making ? ((await making)?.stop().catch(noVideo) ?? null) : noVideo(new Error("the page showed nothing"))))());
  }
}

interface Watched {
  address: string;
  films: Film[];
  close(): Promise<void>;
}

/** A Chrome only for this run: a test never meets the user's accounts, nor another run. */
async function watched(task: Task, byUser: boolean): Promise<Watched> {
  const folders = path.join(dataDir, "browser", "tests");
  // Those of a run the core did not live to end.
  if (live.size === 1) await rm(folders, { recursive: true, force: true }).catch(() => {});
  const folder = path.join(folders, randomBytes(6).toString("hex"));
  const films: Film[] = [];
  const open = new Map<string, Film>();
  const tab = await openTestTab({ kind: "task", id: task.id }, byUser);
  let chrome: Chrome;
  try {
    chrome = await startChrome(folder, {
      onPage: async (sender, made) => {
        if (made.ours) return;
        let film: Film;
        const page = tab.watch(sender, made, (jpeg, view) => film.picture(jpeg, view));
        film = new Film(page, chrome);
        films.push(film);
        open.set(made.targetId, film);
      },
      onPageGone: (targetId) => {
        const film = open.get(targetId);
        if (!film) return;
        open.delete(targetId);
        tab.gone(film.page);
        void film.end();
      },
      onEvent: (e) => [...open.values()].find((f) => f.page.owns(e))?.page.handle(e),
    });
  } catch (e) {
    tab.close();
    throw e;
  }
  const address = openTestAddress(chrome, (targetId, mouse) => open.get(targetId)?.mouse(mouse));
  return {
    address: address.url,
    films,
    async close() {
      address.close();
      tab.close();
      chrome.close();
      await chrome.ended;
      await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
    },
  };
}

/** The command of the project's own `e2e`: in the folder of the config or one above it. */
async function commandIn(dir: string, root: string): Promise<string> {
  for (let at = dir; ; at = path.dirname(at)) {
    const bin = path.join(at, "node_modules", ".bin", "e2e");
    if (await taskDirExists(bin)) return bin;
    if (at === root || at === path.dirname(at)) throw new TestsError("The packages of the project are not installed in this task's folder. Ask the agent to install them.");
  }
}

/** Whose results they are is `task`; `at` is the one whose folder they run in, a step of it or itself. */
export async function startTests(task: Task, ask: WebTestAsk, { by = null, at = task }: { by?: string | null; at?: Task } = {}): Promise<{ over: Promise<void> }> {
  if (live.has(task.id)) throw new TestsError("Tests are running here already.");
  const suite = (await suitesOf(at)).find((s) => s.config === ask.config);
  if (!suite) throw new TestsError(`There is no ${ask.config} in this task's folder.`);
  const folder = foldersOf(at).find(({ name }) => ask.config.startsWith(name))!;
  const config = path.join(folder.dir, ask.config.slice(folder.name.length));
  const dir = path.dirname(config);
  const below = ask.config.slice(0, ask.config.lastIndexOf("/") + 1);
  const only = ask.only?.map(({ file, line }) => {
    if (!suite.tests.some((t) => t.file === file)) throw new TestsError(`There is no test file ${file}.`);
    return file.slice(below.length) + (line === undefined ? "" : `:${line}`);
  });
  const bin = await commandIn(dir, folder.dir);
  // Read again: another one can have begun meanwhile.
  if (live.has(task.id)) throw new TestsError("Tests are running here already.");
  const run: WebTestRun = { config: ask.config, startedAt: Date.now(), by, done: [], says: "" };
  const me: Live = { run, stop: () => {}, stopped: false, dropped: false, over: Promise.resolve() };
  live.set(task.id, me);
  me.over = work(task, me, { bin, dir, config, only: only ?? [], inFolder: (file) => below + file })
    .catch(async (e: Error) => {
      console.warn(`[agetor:browser] a run of tests was lost: ${e.message}`);
      if (!me.dropped) await keep(task.id, { ...(await kept(task.id)), last: lastOf(me, e.message) });
    })
    .finally(() => live.delete(task.id));
  return { over: me.over };
}

/** The run that is under way. */
export const runningTests = (taskId: string): { run: WebTestRun; over: Promise<void> } | null => live.get(taskId) ?? null;

const lastOf = ({ run, stopped }: Live, problem: string | null): LastWebTestRun => ({ config: run.config, at: run.startedAt, ms: Date.now() - run.startedAt, by: run.by, stopped, problem });

async function work(task: Task, me: Live, { bin, dir, config, only, inFolder }: { bin: string; dir: string; config: string; only: string[]; inFolder: (file: string) => string }): Promise<void> {
  const { run } = me;
  const seen = findBrowser() ? await watched(task, run.by === null) : null;
  try {
    const hook = path.join(dataDir, "browser", "test-hook.mjs");
    if (seen) await Bun.write(hook, HOOK);
    // Out of the way of what git sees, unless the packages are those of another folder: e2e keeps to its own.
    const output = path.join((await taskDirIsSymlink(path.join(dir, "node_modules"))) === true ? "" : path.join("node_modules", ".cache"), ".e2e");
    if (me.stopped) return void (me.dropped || (await keep(task.id, { ...(await kept(task.id)), last: lastOf(me, null) })));
    const proc = coreSpawn(
      // One at a time when they are watched: else nobody could follow them, nor tell which video is whose.
      [bin, "run", "--config", path.basename(config), "--output", output, "--reporter", "list,json", "--video", "off", ...(seen ? ["--workers", "1"] : []), "--", ...only],
      {
        cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe",
        env: childEnv({
          NO_COLOR: "1", FORCE_COLOR: undefined, E2E_TELEMETRY_DISABLED: "1", E2E_UPDATE_CHECK_DISABLED: "1",
          ...(seen ? { AGETOR_TEST_BROWSER: seen.address, NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${pathToFileURL(hook).href}`].filter(Boolean).join(" ") } : {}),
        }),
      },
    );
    me.stop = () => {
      proc.kill("SIGINT");
      const forced = setTimeout(() => proc.kill("SIGKILL"), STOP_MS);
      void proc.exited.then(() => clearTimeout(forced));
    };
    const said: string[] = [];
    // An error of the framework can name it.
    const withoutAddress = (text: string) => (seen ? text.replaceAll(seen.address, "ws://127.0.0.1/…") : text);
    const [stdout] = await Promise.all([
      new Response(proc.stdout as ReadableStream).text(),
      eachLine(proc.stderr as ReadableStream<Uint8Array>, (raw) => {
        const line = withoutAddress(raw);
        const done = doneLine(line);
        if (done) run.done.push({ ...done, file: inFolder(done.file) });
        if (!line.trim()) return;
        run.says = line.trim().slice(0, 300);
        said.push(line.slice(0, 1000));
        if (said.length > 200) said.shift();
      }),
      proc.exited,
    ]);
    const report = readReport(withoutAddress(stdout), inFolder);
    const results: WebTestResult[] = [];
    if (report && !me.dropped) {
      await mkdir(shotsFolder(task.id), { recursive: true, mode: 0o700 });
      for (const r of report.results) results.push({ ...r.result, config: run.config, picture: await pictureOf(task.id, path.join(dir, output, "results"), r), video: await videoOf(task.id, seen?.films ?? [], r) });
    }
    if (me.dropped) return;
    // A run that never got to its tests changes nothing about them.
    const ran = results.filter((r) => r.status !== "interrupted" || r.steps.length > 0);
    const before = await kept(task.id);
    const now = new Set(ran.map((r) => r.id));
    const others = before.results.filter((r) => r.config !== run.config || (!now.has(r.id) && (only.length > 0 || me.stopped || ran.length === 0)));
    const problem = me.stopped ? null : report ? report.problem : said.slice(-20).join("\n") || "e2e ended without a word.";
    await keep(task.id, { results: [...others, ...ran], last: lastOf(me, problem) });
  } finally {
    await seen?.close();
  }
}

async function eachLine(stream: ReadableStream<Uint8Array>, on: (line: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  let rest = "";
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const lines = (rest + decoder.decode(value, { stream: true })).split("\n");
    rest = lines.pop()!;
    for (const line of lines) on(line);
  }
  if (rest) on(rest);
}

const newFile = (taskId: string, kind: "png" | "mp4"): string => path.join(shotsFolder(taskId), `test-${randomBytes(8).toString("hex")}.${kind}`);
const LARGEST_PICTURE = 20 * 1024 * 1024;

async function pictureOf(taskId: string, folder: string, { picture }: Reported): Promise<WebTestResult["picture"]> {
  if (!picture || path.isAbsolute(picture) || path.normalize(picture).startsWith("..")) return null;
  const got = await readFileBytes(path.join(folder, picture), { followSymlinks: false, maxBytes: LARGEST_PICTURE });
  if (got.kind !== "ok") return null;
  const png = Buffer.from(got.bytes);
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) return null;
  const file = newFile(taskId, "png");
  await Bun.write(file, png, { mode: 0o600 });
  return { path: file, width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/** Of the first page it opened. */
async function videoOf(taskId: string, films: Film[], { from, to }: Reported): Promise<WebTestResult["video"]> {
  const film = films.find((f) => f.from >= from - 50 && f.from <= to);
  const video = await film?.end();
  if (!video) return null;
  const file = newFile(taskId, "mp4");
  await Promise.all([Bun.write(file, video.mp4, { mode: 0o600 }), Bun.write(posterOf(file), video.poster, { mode: 0o600 })]);
  return { path: file, width: video.width, height: video.height, seconds: video.seconds };
}

/** The user has seen enough, or the task's folder goes (`drop`). Resolves when nothing of the run is left. */
export async function stopTests(taskId: string, { drop = false } = {}): Promise<void> {
  const me = live.get(taskId);
  if (!me) return;
  me.stopped = true;
  me.dropped ||= drop;
  me.stop();
  if (drop) await me.over;
}

/** Agetor quits. */
export function stopAllTests(): void {
  for (const id of live.keys()) void stopTests(id, { drop: true });
}
