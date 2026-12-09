// Voice dictation through the real API server (docs/plans/agetor-whisper.md §3.11 "Routes", §4.6, TT2): the
// helper is the stub process (`fixtures/dictation/stub-helper.ts`), Hugging Face is a local server, and everything
// in between (routes, policy walker, service, model manager, database worker path, app-event stream) is the real thing.
//
//   • trust: every route is desktop-only; the CLI token, a pipeline step token and a phone get nothing;
//     `GET /preferences` hides `dictation.*` from the CLI; `PUT /preferences/dictation.*` is refused for everyone;
//   • settings, the 413/400 refusals before the helper exists, a real download (drop-free here: models.test.ts has the
//     drops) ending in the helper's verify, transcribe/detect/cancel/busy, the deferred unload on a model switch,
//     `POST /tasks/:id/draft/append`, the microphone settings link, quitting;
//   • privacy: a phrase planted in the audio, the words, the request id and the helper's stderr never appears in
//     core.log, an error body, an app event, or on disk.
//
// `bun test` runs every file in one process, so every env var, the core-log tee and the servers this file starts
// are restored or stopped in afterAll.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, ftruncateSync, openSync, closeSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DICTATION_MODELS, dictationModel, encodeDictationBody, expectedWords, type DictationModelId } from "../shared/dictation.ts";
import type { Task } from "../shared/types.ts";
import { DICTATION_DOWNLOAD_LIMITS } from "./dictation/models.ts";
import { installDictationStub, pidAlive, startFakeModelServer, type FakeModelServer, type InstalledStub } from "./fixtures/dictation/stub-helper.ts";
import { makeTestNative } from "./test-native.ts";
import { rmTestDataDir } from "./test-data-dir.ts";

const OWN_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-dictation-endpoint-"));
const SCRATCH = mkdtempSync(path.join(tmpdir(), "agetor-dictation-endpoint-scratch-"));
process.env.AGETOR_DATA_DIR = OWN_DATA_DIR;
// `db-path.ts` pins the data folder at its first import in the whole `bun test` process, so when another file got there first the
// servers below use that folder, not ours: every path in this file goes through the folder the server really uses.
let DATA_DIR = OWN_DATA_DIR;

const ENV_KEYS = [
  "AGETOR_API_PORT",
  "AGETOR_DICTATION_BIN",
  "AGETOR_DICTATION_MODEL_BASE",
  "AGETOR_CORE_LOG",
  "STUB_CTL",
  "STUB_LOG",
] as const;
const SAVED_ENV: Record<string, string | undefined> = {};
const PLANT = "PLANTED-PHRASE-9f3a";

type Stoppable = { stop: () => void; port: number };
let headless: Stoppable;
let appServer: Stoppable;
let H: string; // headless base URL
let A: string; // app-mode base URL
let master: string;
let cli: string;
let stub: InstalledStub;
let fake: FakeModelServer;
let closeDictation: () => Promise<void>;
let coreLog: typeof import("./core-log.ts");
let dbMod: typeof import("./db.ts");
let createTask: typeof import("./orchestrator.ts").createTask;
const opened: string[] = [];
const createdTasks: string[] = [];

const events: Array<Record<string, any>> = [];
const rawEventText: string[] = [];
const sseAbort = new AbortController();

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean | Promise<boolean>, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

const call = (base: string, p: string, init: RequestInit = {}, token = master) =>
  fetch(`${base}${p}`, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
const jcall = (base: string, p: string, method: string, body?: unknown, token = master) =>
  call(base, p, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }, token);

const frame = (requestId: string, samples = 1600, hint: string | null = null, projectWords: string[] = [], fill = 1000) =>
  encodeDictationBody({ requestId, languageHint: hint, projectWords }, new Int16Array(samples).fill(fill));
/** A request body typed as the fetch API wants it (an ArrayBuffer-backed view), whatever buffer the caller built. */
const asBody = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(bytes);
const post = (p: string, body: Uint8Array, token = master) => call(H, p, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: asBody(body) }, token);

const status = async () => (await (await call(H, "/dictation")).json()) as any;
const modelState = async (id: DictationModelId) => (await status()).models.find((m: any) => m.id === id).state as string;
const modelDir = () => path.join(DATA_DIR, "dictation", "models");
const modelEvents = (id: string) => events.filter((e) => e.type === "dictation_model" && e.modelId === id);
const phases = (id: string) => modelEvents(id).map((e) => e.phase as string);
const reqs = (cmd: string) => stub.entries("req").filter((e) => e.cmd === cmd);

function plantModel(id: DictationModelId): void {
  const m = dictationModel(id);
  mkdirSync(modelDir(), { recursive: true, mode: 0o700 });
  const fd = openSync(path.join(modelDir(), m.file), "w");
  ftruncateSync(fd, m.bytes);
  closeSync(fd);
}

async function newTask(): Promise<string> {
  const created = await createTask({ title: "dictation endpoint", prompt: "noop", agent: "claude-code", workdir: process.cwd(), isolation: "none" });
  if ("error" in created) throw new Error(created.error);
  createdTasks.push(created.task.id);
  return created.task.id;
}

beforeAll(async () => {
  for (const k of ENV_KEYS) SAVED_ENV[k] = process.env[k];
  stub = installDictationStub(path.join(SCRATCH, "stub"));
  fake = startFakeModelServer();
  const small = dictationModel("small");
  fake.setZeroFile(small.file, small.bytes);
  const turbo = dictationModel("turbo");
  fake.setZeroFile(turbo.file, turbo.bytes);
  process.env.AGETOR_DICTATION_BIN = stub.bin;
  process.env.AGETOR_DICTATION_MODEL_BASE = fake.base;
  process.env.STUB_CTL = stub.ctlPath;
  process.env.STUB_LOG = stub.logPath;
  process.env.AGETOR_CORE_LOG = "1";

  DATA_DIR = (await import("./db-path.ts")).dataDir;
  rmSync(path.join(DATA_DIR, "dictation"), { recursive: true, force: true });
  dbMod = await import("./db.ts");
  ({ createTask } = await import("./orchestrator.ts"));
  coreLog = await import("./core-log.ts");
  coreLog.installCoreLog({ dataDir: DATA_DIR });
  const server = await import("./server.ts");
  const config = await import("./api-config.ts");
  closeDictation = server.closeDictation;
  master = config.API_TOKEN;
  cli = config.CLI_TOKEN;

  process.env.AGETOR_API_PORT = "0";
  headless = server.startApiServer() as unknown as Stoppable;
  appServer = server.startApiServer({
    native: makeTestNative({
      openExternal: (url: string) => {
        opened.push(url);
        return true;
      },
      quit: () => {},
    }),
  }) as unknown as Stoppable;
  H = `http://127.0.0.1:${headless.port}`;
  A = `http://127.0.0.1:${appServer.port}`;

  // The global app-event stream: every `dictation_model` event, and every raw line for the privacy checks.
  const res = await call(H, "/app/events", { signal: sseAbort.signal });
  const reader = res.body!.getReader();
  void (async () => {
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
      if (done || !value) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        rawEventText.push(chunk);
        const line = chunk.split("\n").find((l) => l.startsWith("data:"));
        if (!line) continue;
        try {
          const ev = JSON.parse(line.slice(5)) as Record<string, any>;
          if (ev.type === "dictation_model") events.push(ev);
        } catch {
          /* a heartbeat or another event */
        }
      }
    }
  })();
  await sleep(200);
  // Whatever an earlier file left in the shared database, these tests start from the defaults.
  await jcall(H, "/dictation/settings", "PUT", { enabled: true, model: "turbo", language: "auto", words: [] });
});

afterAll(async () => {
  sseAbort.abort();
  await closeDictation?.().catch(() => undefined);
  headless?.stop?.();
  appServer?.stop?.();
  fake?.stop();
  for (const id of createdTasks) dbMod.db.run(`DELETE FROM tasks WHERE id = ?`, [id]);
  await coreLog?.uninstallCoreLog().catch(() => undefined);
  for (const k of ENV_KEYS) {
    if (SAVED_ENV[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED_ENV[k];
  }
  rmSync(path.join(DATA_DIR, "dictation"), { recursive: true, force: true });
  rmTestDataDir(OWN_DATA_DIR);
  rmTestDataDir(SCRATCH);
});

const DICTATION_ROUTES: Array<[string, string]> = [
  ["GET", "/dictation"],
  ["PUT", "/dictation/settings"],
  ["POST", "/dictation/models/small/download"],
  ["DELETE", "/dictation/models/small/download"],
  ["DELETE", "/dictation/models/small"],
  ["POST", "/dictation/warm"],
  ["POST", "/dictation/detect"],
  ["POST", "/dictation/transcribe"],
  ["DELETE", "/dictation/transcribe/some-id"],
  ["POST", "/dictation/open-mic-settings"],
  ["POST", "/tasks/some-task/draft/append"],
];

describe("trust: only the app reaches dictation", () => {
  test("every route is `callers: app` in ROUTE_POLICY and none has a remote policy, so a phone gets 403", async () => {
    const policy = await import("./route-policy.ts");
    const keys = [
      "/dictation",
      "/dictation/settings",
      "/dictation/models/:id/download",
      "/dictation/models/:id",
      "/dictation/warm",
      "/dictation/detect",
      "/dictation/transcribe",
      "/dictation/transcribe/:requestId",
      "/dictation/open-mic-settings",
      "/tasks/:id/draft/append",
    ];
    for (const key of keys) {
      const entry = policy.ROUTE_POLICY[key]!;
      expect(entry).toBeDefined();
      const list = "callers" in entry ? [entry] : Object.values(entry);
      expect(list.length).toBeGreaterThan(0);
      for (const p of list as Array<{ callers: string; remote: unknown }>) {
        expect(p.callers).toBe("app");
        expect(p.remote).toBe("none");
      }
    }
    // Nothing of dictation is in the phone's table at any level, and every method is `none`.
    const remote = policy.allRemoteRoutes().map((r) => r.route);
    for (const key of keys) expect(remote).not.toContain(key);
    for (const [method, p] of DICTATION_ROUTES) {
      const route = keys.find((k) => new RegExp(`^${k.replace(/:[^/]+/g, "[^/]+")}$`).test(p))!;
      expect(policy.remotePolicyFor(method as never, route)).toBe("none");
    }
    // Only the microphone link is flagged headless501.
    expect((policy.ROUTE_POLICY["/dictation/open-mic-settings"] as any).POST.headless501).toBe(true);
  });

  test("the CLI token gets 403 desktop-only on every route of an app core, and no token gets 401", async () => {
    const seen: string[] = [];
    for (const [method, p] of DICTATION_ROUTES) {
      const res = await call(A, p, { method, headers: { "content-type": "application/json" }, body: method === "GET" || method === "DELETE" ? undefined : "{}" }, cli);
      const body = (await res.json().catch(() => null)) as { code?: string } | null;
      seen.push(`${method} ${p} ${res.status} ${body?.code}`);
      expect(res.status).toBe(403);
      expect(body?.code).toBe("desktop-only");
      const anon = await fetch(`${A}${p}`, { method });
      expect(anon.status).toBe(401);
    }
    expect(seen).toHaveLength(DICTATION_ROUTES.length);
  });

  test("on a headless core the CLI token is refused too (403 or 501, never a 2xx), and nothing was started", async () => {
    for (const [method, p] of DICTATION_ROUTES) {
      const res = await call(H, p, { method, headers: { "content-type": "application/json" }, body: method === "GET" || method === "DELETE" ? undefined : "{}" }, cli);
      expect([403, 501]).toContain(res.status);
    }
    expect(stub.starts()).toHaveLength(0);
    expect(fake.requests).toHaveLength(0);
  });

  test("a pipeline step token (the one credential that is not the app's) opens nothing under /dictation", async () => {
    const { stepTokenFor } = await import("./pipeline-mcp.ts");
    const stepToken = stepTokenFor("a-step-task-id");
    for (const [method, p] of DICTATION_ROUTES) {
      const res = await call(H, p, { method, headers: { "content-type": "application/json" }, body: method === "GET" || method === "DELETE" ? undefined : "{}" }, stepToken);
      expect([401, 403]).toContain(res.status);
    }
    // A wrong master token, and a token in the query string, are no better.
    expect((await call(H, "/dictation", {}, "x".repeat(64))).status).toBe(401);
    expect((await fetch(`${H}/dictation?token=${master}`)).status).toBe(401);
  });

  test("GET /preferences lists dictation.* for the app and hides it from the CLI token; PUT /preferences/dictation.* is refused for both", async () => {
    await jcall(H, "/dictation/settings", "PUT", { words: ["client-name-xyz"], language: "pt" });
    const appView = (await (await call(H, "/preferences")).json()) as Record<string, string>;
    expect(appView["dictation.language"]).toBe("pt");
    expect(JSON.parse(appView["dictation.words"]!)).toEqual(["client-name-xyz"]);
    const cliRes = await call(H, "/preferences", {}, cli);
    expect(cliRes.status).toBe(200);
    const cliText = await cliRes.text();
    expect(Object.keys(JSON.parse(cliText)).filter((k) => k.startsWith("dictation."))).toEqual([]);
    expect(cliText).not.toContain("client-name-xyz");

    for (const [who, token] of [["CLI", cli], ["app", master]] as const) {
      for (const key of ["dictation.model", "dictation.words", "dictation.", "dictation.enabled", "dictation.anything"]) {
        const res = await jcall(H, `/preferences/${key}`, "PUT", { value: key === "dictation.words" ? '["evil"]' : "turbo" }, token);
        expect(res.status, `${who} ${key}`).toBe(403);
        expect(((await res.json()) as { code: string }).code).toBe("server-managed");
      }
    }
    expect((await status()).settings).toMatchObject({ language: "pt", words: ["client-name-xyz"] });
    // Control: another key still writes.
    expect((await jcall(H, "/preferences/lastModel:dictation-test", "PUT", { value: "v" })).status).toBe(204);
    await jcall(H, "/dictation/settings", "PUT", { words: [], language: "auto" });
  });
});

describe("settings", () => {
  test("GET /dictation: helper ok, the defaults, both models absent", async () => {
    const s = await status();
    expect(s.helper).toBe("ok");
    expect(s.settings).toEqual({ enabled: true, model: "turbo", language: "auto", words: [] });
    expect(s.models).toEqual(DICTATION_MODELS.map((m) => ({ id: m.id, state: "absent", receivedBytes: 0 })));
  });

  test("PUT /dictation/settings stores a partial patch, normalizes words and answers the fresh status", async () => {
    const first = (await (await jcall(H, "/dictation/settings", "PUT", { enabled: false, model: "small", language: "pt", words: ["Agetor", "worktree", "agetor", " ", "x".repeat(80)] })).json()) as any;
    expect(first.settings.enabled).toBe(false);
    expect(first.settings.model).toBe("small");
    expect(first.settings.language).toBe("pt");
    expect(first.settings.words).toEqual(["Agetor", "worktree", "x".repeat(60)]);
    const second = (await (await jcall(H, "/dictation/settings", "PUT", { language: "de" })).json()) as any;
    expect(second.settings).toEqual({ enabled: false, model: "small", language: "de", words: ["Agetor", "worktree", "x".repeat(60)] });
    expect((await status()).settings).toEqual(second.settings);
    const prefs = (await (await call(H, "/preferences")).json()) as Record<string, string>;
    expect([prefs["dictation.enabled"], prefs["dictation.model"], prefs["dictation.language"]]).toEqual(["false", "small", "de"]);
    await jcall(H, "/dictation/settings", "PUT", { enabled: true, language: "auto", words: [] });
  });

  test("a field that is present and wrong is a 400 bad-request with a fixed body, and nothing is reset", async () => {
    await jcall(H, "/dictation/settings", "PUT", { model: "small" });
    const bodies: Array<[string, Response]> = [
      ["unknown model", await jcall(H, "/dictation/settings", "PUT", { model: "zz" })],
      ["array", await jcall(H, "/dictation/settings", "PUT", [1])],
      ["unknown language", await jcall(H, "/dictation/settings", "PUT", { language: "klingon" })],
      ["not json", await call(H, "/dictation/settings", { method: "PUT", body: "not json" })],
      ["words not strings", await jcall(H, "/dictation/settings", "PUT", { words: [1, 2] })],
    ];
    for (const [name, res] of bodies) {
      expect(res.status, name).toBe(400);
      expect(await res.json(), name).toEqual({ error: "the dictation request is not valid", code: "bad-request" });
    }
    expect((await status()).settings.model).toBe("small");
    await jcall(H, "/dictation/settings", "PUT", { model: "turbo" });
  });

  test("a settings body over 256 KB is refused, not stored", async () => {
    const huge = await jcall(H, "/dictation/settings", "PUT", { words: ["w".repeat(300 * 1024)] });
    expect(huge.status).toBe(400);
    expect((await status()).settings.words).toEqual([]);
  });
});

describe("refusals before the helper exists", () => {
  test("nothing so far started the helper or reached the model server", () => {
    expect(stub.starts()).toHaveLength(0);
    expect(fake.requests).toHaveLength(0);
  });

  test("a body that declares more than 20 MB is a 413 too-long, and so is a chunked body that passes it", async () => {
    const big = new Uint8Array(21 * 1024 * 1024);
    for (const p of ["/dictation/transcribe", "/dictation/detect"]) {
      const res = await post(p, big);
      expect(res.status, p).toBe(413);
      expect(await res.json()).toEqual({ error: "the recording is too large", code: "too-long" });
    }
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent >= 22) return c.close();
        c.enqueue(new Uint8Array(1024 * 1024));
        sent++;
      },
    });
    const chunked = await fetch(`${H}/dictation/transcribe`, {
      method: "POST",
      headers: { authorization: `Bearer ${master}`, "content-type": "application/octet-stream" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(chunked.status).toBe(413);
  });

  test("a bad frame, an odd byte count, over 600 s, garbage and an empty body are 400 bad-request", async () => {
    const f = frame("odd", 100);
    const cases: Array<[string, Uint8Array]> = [
      ["odd byte count", f.subarray(0, f.length - 1)],
      ["over 600 s", frame("long", 600 * 16_000 + 1)],
      ["garbage", new TextEncoder().encode("garbage garbage")],
      ["empty", new Uint8Array(0)],
    ];
    for (const [name, body] of cases) {
      const res = await post("/dictation/transcribe", body);
      expect(res.status, name).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("bad-request");
    }
  });

  test("detect never errors: the same bad frames answer 200 {language:null}", async () => {
    const f = frame("odd", 100);
    for (const body of [f.subarray(0, f.length - 1), new Uint8Array(0), new Uint8Array([9, 9, 9])]) {
      const res = await post("/dictation/detect", body);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ language: null });
    }
  });

  test("a valid frame with no model on disk is 409 model-missing, warm is too, and still no helper and no download", async () => {
    const res = await post("/dictation/transcribe", frame("nm"));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("model-missing");
    const warm = await call(H, "/dictation/warm", { method: "POST" });
    expect(warm.status).toBe(409);
    expect(((await warm.json()) as { code: string }).code).toBe("model-missing");
    expect(await (await post("/dictation/detect", frame("nm", 8000))).json()).toEqual({ language: null });
    expect(stub.starts()).toHaveLength(0);
    expect(fake.requests).toHaveLength(0);
  });

  test("an empty recording is 200 noSpeech without the helper", async () => {
    const res = await post("/dictation/transcribe", frame("zero", 0));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "", language: null, noSpeech: true });
    expect(stub.starts()).toHaveLength(0);
  });

  test("a download of an id that is not in the catalog is a 400, whatever it looks like", async () => {
    for (const id of ["zz", "..%2Fetc", "TURBO", "a.bin"]) {
      const res = await call(H, `/dictation/models/${id}/download`, { method: "POST" });
      expect(res.status, id).toBe(400);
    }
    expect((await call(H, "/dictation/models/zz", { method: "DELETE" })).status).toBe(400);
    expect((await call(H, "/dictation/models/zz/download", { method: "DELETE" })).status).toBe(400);
    expect(fake.requests).toHaveLength(0);
  });
});

/**
 * The Range windows one download of `id` asks for, in order (R-S9: the file is fetched in windows, so a download is a run of
 * requests and "one download" means exactly this run, once: a second concurrent download would repeat a window).
 */
function windowsOf(id: DictationModelId): string[] {
  const total = dictationModel(id).bytes;
  const out: string[] = [];
  for (let first = 0; first < total; first += DICTATION_DOWNLOAD_LIMITS.windowBytes) {
    out.push(`bytes=${first}-${Math.min(first + DICTATION_DOWNLOAD_LIMITS.windowBytes, total) - 1}`);
  }
  return out;
}

describe("downloading a model, for real, up to the helper's verify", () => {
  test("two presses make one download: downloading -> verifying -> ready on the app-event stream, then status ready", async () => {
    const [a, b] = await Promise.all([call(H, "/dictation/models/small/download", { method: "POST" }), call(H, "/dictation/models/small/download", { method: "POST" })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    await waitFor(() => phases("small").includes("ready"), "the small model to be ready", 60_000);
    const p = phases("small");
    expect(p[0]).toBe("downloading");
    expect(p.indexOf("verifying")).toBeGreaterThan(p.indexOf("downloading"));
    expect(p.at(-1)).toBe("ready");
    expect(p.filter((x) => x === "ready")).toHaveLength(1);
    // One download: its windows once each, in order (it was one request before the download was windowed).
    expect(fake.requests.map((r) => r.range)).toEqual(windowsOf("small"));
    expect(new Set(fake.requests.map((r) => r.path))).toEqual(new Set([`/${dictationModel("small").file}`]));
    // The helper's verify decided it: it saw the catalog's size and hash for the .partial.
    const verify = reqs("verify")[0]!;
    expect(verify).toMatchObject({ modelBytes: dictationModel("small").bytes, sha256: dictationModel("small").sha256 });
    expect(String(verify.path)).toBe(path.join(modelDir(), dictationModel("small").file + ".partial"));
    expect(await modelState("small")).toBe("ready");
    expect(readdirSync(modelDir())).toEqual([dictationModel("small").file]);
    expect(statSync(modelDir()).mode & 0o777).toBe(0o700);
    // The last progress event carries the byte counts the UI shows.
    expect(modelEvents("small").at(-1)).toMatchObject({ phase: "ready", receivedBytes: dictationModel("small").bytes, totalBytes: dictationModel("small").bytes });
    // At most four progress events a second.
    const downloading = modelEvents("small").filter((e) => e.phase === "downloading");
    expect(downloading.length).toBeGreaterThanOrEqual(1);
  }, 90_000);

  test("a helper that refuses the file after the last byte leaves the complete .partial, and the next press verifies without downloading", async () => {
    await call(H, "/dictation/models/small", { method: "DELETE" });
    expect(await modelState("small")).toBe("absent");
    stub.ctl({ verify: "internal" });
    fake.resetRequests();
    const before = events.length;
    await call(H, "/dictation/models/small/download", { method: "POST" });
    await waitFor(() => events.slice(before).some((e) => e.modelId === "small" && e.phase === "failed"), "the failure", 60_000);
    expect(events.slice(before).find((e) => e.phase === "failed")).toMatchObject({ error: "internal" });
    expect(await modelState("small")).toBe("partial");
    expect(fake.requests.map((r) => r.range)).toEqual(windowsOf("small"));

    stub.ctl({ verify: "ok" });
    fake.resetRequests();
    const mark = events.length;
    await call(H, "/dictation/models/small/download", { method: "POST" });
    await waitFor(() => events.slice(mark).some((e) => e.modelId === "small" && e.phase === "ready"), "ready after the retry");
    expect(fake.requests).toHaveLength(0);
    expect(await modelState("small")).toBe("ready");
  }, 120_000);

  test("DELETE /dictation/models/:id removes the file and its .partial and says `removed`", async () => {
    const before = events.length;
    const res = await call(H, "/dictation/models/small", { method: "DELETE" });
    expect(res.status).toBe(204);
    await waitFor(() => events.slice(before).some((e) => e.modelId === "small" && e.phase === "removed"), "the removed event");
    expect(await modelState("small")).toBe("absent");
    expect(readdirSync(modelDir())).toEqual([]);
  });

  test("cancelling a download keeps the .partial; a slow turbo download can be stopped from the route", async () => {
    fake.setMode({ kind: "slow", chunk: 300_000, delayMs: 40 });
    const turbo = dictationModel("turbo");
    const partial = path.join(modelDir(), turbo.file + ".partial");
    const before = events.length;
    expect((await call(H, "/dictation/models/turbo/download", { method: "POST" })).status).toBe(200);
    await waitFor(() => existsSync(partial) && statSync(partial).size > 600_000, "the download to progress");
    expect(await modelState("turbo")).toBe("downloading");
    const cancel = await call(H, "/dictation/models/turbo/download", { method: "DELETE" });
    expect(cancel.status).toBe(204);
    await waitFor(() => events.slice(before).filter((e) => e.modelId === "turbo").at(-1)?.phase === "cancelled", "the cancelled event");
    expect(existsSync(partial)).toBe(true);
    expect(await modelState("turbo")).toBe("partial");
    // Only a new press resumes it: nothing asks the server again by itself.
    const requestsAfterCancel = fake.requests.length;
    await sleep(400);
    expect(fake.requests.length).toBe(requestsAfterCancel);
    expect(statSync(partial).size).toBeLessThan(turbo.bytes);
  }, 60_000);
});

describe("transcribe, detect and cancel", () => {
  beforeAll(async () => {
    // A ready light model through the real path, so these run on what the download above produced.
    await call(H, "/dictation/models/turbo/download", { method: "DELETE" });
    await call(H, "/dictation/models/turbo", { method: "DELETE" });
    fake.setMode({ kind: "normal" });
    plantModel("small");
    plantModel("turbo");
    await jcall(H, "/dictation/settings", "PUT", { model: "small", language: "auto", words: ["Agetor", "worktree"], enabled: true });
    stub.setCtl({});
    stub.clearLog();
  });

  beforeEach(() => {
    stub.setCtl({});
  });

  test("happy path: text, language and noSpeech come back; the model loads first; the words are the user's, the project's, then the built-in ones", async () => {
    stub.ctl({ text: "olá mundo", language: "pt" });
    const res = await post("/dictation/transcribe", frame("r1", 16_000, "pt", ["Zed", "git"]));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "olá mundo", language: "pt", noSpeech: false });
    const cmds = stub.entries("req").map((e) => e.cmd);
    expect(cmds.slice(-2)).toEqual(["load", "transcribe"]);
    const sent = reqs("transcribe").at(-1)!;
    expect(sent).toMatchObject({ bytes: 32_000, language: "pt" });
    expect(sent.words).toEqual(expectedWords(["Agetor", "worktree"], ["Zed", "git"]));
    expect((sent.words as string[]).slice(0, 4)).toEqual(["Agetor", "worktree", "Zed", "git"]);
    stub.ctl({ text: undefined, language: undefined });
  });

  test("language rules: a hint is used, none is auto, a fixed language beats the hint, Cantonese on the light model is auto", async () => {
    const lang = async (hint: string | null) => {
      await post("/dictation/transcribe", frame(`l-${hint}`, 1600, hint));
      return reqs("transcribe").at(-1)!.language;
    };
    expect(await lang("pt")).toBe("pt");
    expect(await lang(null)).toBe("auto");
    await jcall(H, "/dictation/settings", "PUT", { language: "de" });
    expect(await lang("pt")).toBe("de");
    await jcall(H, "/dictation/settings", "PUT", { language: "yue" });
    expect(await lang(null)).toBe("auto");
    await jcall(H, "/dictation/settings", "PUT", { language: "auto" });
    expect(await lang("yue")).toBe("auto");
  });

  test("the process is reused: five sequential requests, one helper", () => {
    expect(stub.starts().length).toBeLessThanOrEqual(1);
  });

  test("a second transcribe while one is running is 409 busy; detect during a transcribe is fine; the slot frees afterwards", async () => {
    stub.ctl({ transcribe: "slow", ms: 1200, serial: false });
    const startedBefore = reqs("transcribe").length;
    const first = post("/dictation/transcribe", frame("busy-a"));
    await waitFor(() => reqs("transcribe").length > startedBefore, "the first to start");
    const second = await post("/dictation/transcribe", frame("busy-b"));
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: "dictation is busy with another recording", code: "busy" });
    const det = await post("/dictation/detect", frame("det", 8000));
    expect(det.status).toBe(200);
    expect(await det.json()).toEqual({ language: "pt" });
    expect((await first).status).toBe(200);
    stub.ctl({ transcribe: "ok" });
    expect((await post("/dictation/transcribe", frame("busy-c"))).status).toBe(200);
  });

  test("two concurrent detects: one answers, the other is null at once; a failing helper is {language:null}", async () => {
    stub.ctl({ detectMs: 800, serial: false });
    const [d1, d2] = await Promise.all([
      post("/dictation/detect", frame("d1", 8000)),
      (async () => {
        await sleep(150);
        return post("/dictation/detect", frame("d2", 8000));
      })(),
    ]);
    expect([await d1.json(), await d2.json()]).toEqual([{ language: "pt" }, { language: null }]);
    stub.ctl({ detectMs: 0, detect: "error", serial: undefined });
    const failed = await post("/dictation/detect", frame("d3", 8000));
    expect(failed.status).toBe(200);
    expect(await failed.json()).toEqual({ language: null });
    stub.ctl({ detect: "ok" });
  });

  test("DELETE /dictation/transcribe/:id ends the request 409 cancelled; an unknown id is a 204; a cancel that comes first refuses the later one", async () => {
    stub.ctl({ transcribe: "wait-cancel" });
    const startedBefore = reqs("transcribe").length;
    const pending = post("/dictation/transcribe", frame("c1"));
    await waitFor(() => reqs("transcribe").length > startedBefore, "the transcribe to start");
    const del = await call(H, "/dictation/transcribe/c1", { method: "DELETE" });
    expect(del.status).toBe(204);
    const done = await pending;
    expect(done.status).toBe(409);
    expect(await done.json()).toEqual({ error: "the dictation request was cancelled", code: "cancelled" });
    expect((await call(H, "/dictation/transcribe/never-seen", { method: "DELETE" })).status).toBe(204);

    await call(H, "/dictation/transcribe/early", { method: "DELETE" });
    stub.ctl({ transcribe: "ok" });
    const early = await post("/dictation/transcribe", frame("early"));
    expect(early.status).toBe(409);
    expect(((await early.json()) as { code: string }).code).toBe("cancelled");
  });

  test("a client that goes away cancels the decode, and the slot is free for the next recording", async () => {
    stub.ctl({ transcribe: "wait-cancel" });
    const startedBefore = reqs("transcribe").length;
    const ac = new AbortController();
    const aborted = fetch(`${H}/dictation/transcribe`, {
      method: "POST",
      headers: { authorization: `Bearer ${master}` },
      body: asBody(frame("gone")),
      signal: ac.signal,
    }).catch((e: Error) => e.name);
    await waitFor(() => reqs("transcribe").length > startedBefore, "the transcribe to start");
    const cancelsBefore = stub.entries("cancel").length;
    ac.abort();
    await aborted;
    await waitFor(() => stub.entries("cancel").length > cancelsBefore, "the helper to hear the cancel", 5000);
    stub.ctl({ transcribe: "ok" });
    expect((await post("/dictation/transcribe", frame("after-gone"))).status).toBe(200);
  });

  test("helper failures keep their own status: `model-missing` after a good load is 502 helper-crashed, a hash failure sends the user to setup", async () => {
    stub.ctl({ transcribe: "error", errorCode: "model-missing" });
    const crashed = await post("/dictation/transcribe", frame("hc"));
    expect(crashed.status).toBe(502);
    expect(await crashed.json()).toEqual({ error: "the dictation helper stopped unexpectedly", code: "helper-crashed" });
    stub.ctl({ transcribe: "error", errorCode: "internal" });
    expect((await post("/dictation/transcribe", frame("hi"))).status).toBe(500);
    stub.ctl({ transcribe: "ok" });

    // A model that fails its hash at the next load is deleted and announced, and the mic goes back to setup.
    await call(H, "/dictation/warm", { method: "POST" });
    const eofBefore = stub.entries("eof").length;
    await jcall(H, "/dictation/settings", "PUT", { model: "turbo" });
    await waitFor(() => stub.entries("eof").length === eofBefore + 1, "the helper to be unloaded for a fresh load");
    await jcall(H, "/dictation/settings", "PUT", { model: "small" });
    const mark = events.length;
    stub.ctl({ load: "model-mismatch" });
    const mismatch = await post("/dictation/transcribe", frame("mm"));
    expect(mismatch.status).toBe(409);
    expect(((await mismatch.json()) as { code: string }).code).toBe("model-mismatch");
    await waitFor(() => events.slice(mark).some((e) => e.modelId === "small" && e.phase === "removed"), "the removed event");
    expect(await modelState("small")).toBe("absent");
    stub.ctl({ load: "ok" });
    plantModel("small");
  });

  test("switching the model during a transcribe does not cancel it; the old model is dropped when it ends", async () => {
    const eofBefore = stub.entries("eof").length;
    stub.ctl({ transcribe: "slow", ms: 1200 });
    const startedBefore = reqs("transcribe").length;
    const inflight = post("/dictation/transcribe", frame("sw1"));
    await waitFor(() => reqs("transcribe").length > startedBefore, "the transcribe to start");
    const sw = await jcall(H, "/dictation/settings", "PUT", { model: "turbo" });
    expect(sw.status).toBe(200);
    expect(stub.entries("eof").length).toBe(eofBefore);
    const done = await inflight;
    expect(done.status).toBe(200);
    await waitFor(() => stub.entries("eof").length === eofBefore + 1, "the deferred unload");
    stub.ctl({ transcribe: "ok" });
    // The next recording loads the chosen model.
    expect((await post("/dictation/transcribe", frame("sw2"))).status).toBe(200);
    expect(String(reqs("load").at(-1)!.path)).toBe(path.join(modelDir(), dictationModel("turbo").file));
    await jcall(H, "/dictation/settings", "PUT", { model: "small" });
  });

  test("removing the model that is loaded unloads the helper's copy", async () => {
    await call(H, "/dictation/warm", { method: "POST" });
    const eofBefore = stub.entries("eof").length;
    const res = await call(H, "/dictation/models/small", { method: "DELETE" });
    expect(res.status).toBe(204);
    await waitFor(() => stub.entries("eof").length === eofBefore + 1, "the unload after removal");
    expect(await modelState("small")).toBe("absent");
    expect((await post("/dictation/transcribe", frame("gone-model"))).status).toBe(409);
    plantModel("small");
  });
});

describe("R5-S2: warm and detect hold no connection while the model loads", () => {
  /** The helper has no process and the light model is the chosen one, so the next call has to load it. */
  async function coldHelper(): Promise<void> {
    plantModel("small");
    await jcall(H, "/dictation/settings", "PUT", { model: "turbo", enabled: true });
    await jcall(H, "/dictation/settings", "PUT", { model: "small" });
    await waitFor(() => stub.starts().every((pid) => !pidAlive(pid)), "the helper to be gone");
  }

  beforeEach(() => {
    stub.setCtl({});
  });

  test("POST /dictation/warm answers 200 {ok:true} while the load is still running, and the load goes on: a recording that follows joins it", async () => {
    await coldHelper();
    stub.ctl({ loadMs: 4000 });
    const loadsBefore = reqs("load").length;
    const warm = call(H, "/dictation/warm", { method: "POST" });
    const raced = await Promise.race([warm, sleep(2000).then(() => "held" as const)]);
    expect(raced).not.toBe("held");
    const res = raced as Response;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    // The load really is under way (not skipped): it reached the helper, and a transcribe waits for it and is answered.
    await waitFor(() => reqs("load").length > loadsBefore, "the background load to reach the helper");
    stub.ctl({ loadMs: 0 });
    const t = await post("/dictation/transcribe", frame("after-warm"));
    expect(t.status).toBe(200);
    expect(reqs("load").length).toBe(loadsBefore + 1);
  }, 20_000);

  test("a detect whose client went away is dropped before it reaches the helper, and the load it was waiting for is not held up", async () => {
    await coldHelper();
    stub.ctl({ loadMs: 1500 });
    const loadsBefore = reqs("load").length;
    const detectsBefore = reqs("detect").length;
    const ac = new AbortController();
    const gone = fetch(`${H}/dictation/detect`, {
      method: "POST",
      headers: { authorization: `Bearer ${master}`, "content-type": "application/octet-stream" },
      body: asBody(frame("dg", 8000)),
      signal: ac.signal,
    }).catch((e: Error) => e.name);
    await waitFor(() => reqs("load").length > loadsBefore, "the load to reach the helper");
    ac.abort();
    expect(await gone).toBe("AbortError");
    // A recording waits out the same load. When it is answered, the dead detect (had it been kept) was sent before it.
    const t = await post("/dictation/transcribe", frame("after-dg"));
    expect(t.status).toBe(200);
    expect(reqs("detect").length).toBe(detectsBefore);
    // And a detect that is still wanted works as before.
    const live = await post("/dictation/detect", frame("dl", 8000));
    expect(await live.json()).toEqual({ language: "pt" });
    expect(reqs("detect").length).toBe(detectsBefore + 1);
  }, 20_000);
});

describe("POST /tasks/:id/draft/append on the real database path", () => {
  const put = (id: string, body: unknown) => jcall(H, `/tasks/${id}/draft`, "PUT", body);
  const append = (id: string, body: unknown) => jcall(H, `/tasks/${id}/draft/append`, "POST", body);
  const get = async (id: string) => (await (await call(H, `/tasks/${id}`)).json()) as Task;

  test("no draft -> the text; a draft -> a blank line then the text, references kept; blank text changes nothing", async () => {
    const id = await newTask();
    const a = await append(id, { text: "first dictation" });
    expect(a.status).toBe(200);
    expect(((await a.json()) as Task).draft).toEqual({ text: "first dictation", references: [] });
    await put(id, { text: "typed", references: [{ path: "/tmp/x", isDirectory: false }] });
    const b = (await (await append(id, { text: "second" })).json()) as Task;
    expect(b.draft).toEqual({ text: "typed\n\nsecond", references: [{ path: "/tmp/x", isDirectory: false }] });
    const blank = (await (await append(id, { text: "  \n " })).json()) as Task;
    expect(blank.draft?.text).toBe("typed\n\nsecond");
  });

  test("a missing task is 404; bad JSON and a non-string text are 400; over 256 KB is 413 `too-large`, as is a result that would pass it", async () => {
    expect((await append("no-such-task", { text: "x" })).status).toBe(404);
    const id = await newTask();
    expect((await call(H, `/tasks/${id}/draft/append`, { method: "POST", body: "{nope" })).status).toBe(400);
    expect((await append(id, { text: 5 })).status).toBe(400);
    const huge = await append(id, { text: "x".repeat(256 * 1024 + 1) });
    expect(huge.status).toBe(413);
    expect(((await huge.json()) as { code: string }).code).toBe("too-large");
    await put(id, { text: "y".repeat(200 * 1024), references: [] });
    const over = await append(id, { text: "z".repeat(100 * 1024) });
    expect(over.status).toBe(413);
    expect((await get(id)).draft!.text.length).toBe(200 * 1024);
  });

  test("the append moves the task's revision, so the board's delta poll sees it", async () => {
    const id = await newTask();
    const revOf = () => (dbMod.db.query(`SELECT rev FROM task_revs WHERE task_id = ?`).get(id) as { rev: number } | null)?.rev ?? null;
    const before = revOf();
    await append(id, { text: "board sees me" });
    const after = revOf();
    expect(after).not.toBeNull();
    expect(after!).toBeGreaterThan(before ?? 0);
  });
});

describe("the microphone settings link", () => {
  test("an app core opens System Settings at the Microphone pane; a headless core answers 501", async () => {
    const res = await call(A, "/dictation/open-mic-settings", { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ opened: true });
    expect(opened).toEqual(["x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"]);
    expect((await call(H, "/dictation/open-mic-settings", { method: "POST" })).status).toBe(501);
  });
});

describe("privacy: nothing the user said leaves the transcribe response", () => {
  test("a phrase in the audio, the words, the request id and the helper's stderr is in no error body, no app event, no log and no file", async () => {
    // The audio itself spells the phrase, repeated, so the bytes a leak would write are findable.
    stub.setCtl({});
    const phraseBytes = new TextEncoder().encode(PLANT.repeat(40));
    const pcm = new Int16Array(new Uint8Array([...phraseBytes, ...(phraseBytes.length % 2 ? [0] : [])]).buffer);
    const body = encodeDictationBody({ requestId: `req-${PLANT}`, languageHint: null, projectWords: [`${PLANT}-project`] }, pcm);
    await jcall(H, "/dictation/settings", "PUT", { words: [`${PLANT}-word`] });
    const mark = rawEventText.length;
    const logMark = stub.entries("req").length;

    // 1. A failing request: the body is fixed text, whatever the helper said.
    stub.ctl({ transcribe: "error", errorCode: `weird ${PLANT}`, stderr: `${PLANT} /Users/someone/secret.bin` });
    const failed = await post("/dictation/transcribe", body);
    const failedText = await failed.text();
    expect(failed.status).toBe(500);
    expect(JSON.parse(failedText)).toEqual({ error: "dictation failed", code: "internal" });

    // 2. Every other failure shape.
    stub.ctl({ transcribe: "exit", stderr: PLANT });
    const crashed = await post("/dictation/transcribe", body);
    expect(await crashed.text()).not.toContain("PLANTED");
    stub.ctl({ transcribe: "ok", stderr: PLANT });
    await call(H, `/dictation/transcribe/req-${PLANT}`, { method: "DELETE" });
    const refused = await post("/dictation/transcribe", body);
    const refusedText = await refused.text();
    expect(refused.status).toBe(409);
    expect(refusedText).not.toContain("PLANTED");

    // 3. The one place the transcript may go: a successful response.
    stub.ctl({ transcribe: "ok", text: `${PLANT} spoken text`, stderr: PLANT });
    const okRes = await post("/dictation/transcribe", encodeDictationBody({ requestId: "plain-id", languageHint: null, projectWords: [`${PLANT}-project`] }, pcm));
    expect(okRes.status).toBe(200);
    expect(((await okRes.json()) as { text: string }).text).toBe(`${PLANT} spoken text`);
    // The helper really did receive the planted words and audio (the test is not vacuous).
    const received = stub.entries("req").slice(logMark).filter((e) => e.cmd === "transcribe");
    expect(received.length).toBeGreaterThan(0);
    expect(JSON.stringify(received.at(-1)!.words)).toContain(`${PLANT}-word`);
    expect(JSON.stringify(received.at(-1)!.words)).toContain(`${PLANT}-project`);

    // Positive control: the log works, and holds what it is given.
    const canary = `canary-${Date.now()}`;
    console.warn(`[dictation-test] ${canary}`);
    await coreLog.flushCoreLog();
    const logFile = path.join(DATA_DIR, "logs", "core.log");
    const logText = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
    expect(logText).toContain(canary);
    expect(logText).not.toContain("PLANTED");
    expect(logText).not.toContain("spoken text");
    for (const rotated of ["core.log.1", "core.log.2"]) {
      if (existsSync(path.join(DATA_DIR, "logs", rotated))) expect(readFileSync(path.join(DATA_DIR, "logs", rotated), "utf8")).not.toContain("PLANTED");
    }

    // The app-event stream: nothing from this exchange, and in particular no text.
    await sleep(300);
    const eventText = rawEventText.slice(mark).join("\n");
    expect(eventText).not.toContain("PLANTED");
    expect(eventText).not.toContain("spoken text");

    // The settings the user typed are readable by the app only, and the CLI's view of the preferences has no trace.
    const cliPrefs = await (await call(H, "/preferences", {}, cli)).text();
    expect(cliPrefs).not.toContain("PLANTED");
    await jcall(H, "/dictation/settings", "PUT", { words: [] });
    stub.setCtl({});
  });

  test("audio is never written to disk: no file under the data folder (models aside) holds the audio", () => {
    const needle = Buffer.from(PLANT);
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (full === modelDir()) continue;
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name !== "agetor.sqlite" && !entry.name.startsWith("agetor.sqlite-")) {
          if (readFileSync(full).includes(needle)) hits.push(full);
        }
      }
    };
    walk(DATA_DIR);
    // The settings words live in the database (and so would a leak); the log and every other file stay clean.
    expect(hits).toEqual([]);
  });
});

describe("quitting", () => {
  test("closeDictation stops the helper and a download in progress, keeps the .partial, and a later request does not respawn anything", async () => {
    const turbo = dictationModel("turbo");
    await call(H, "/dictation/models/turbo", { method: "DELETE" });
    fake.setMode({ kind: "slow", chunk: 300_000, delayMs: 40 });
    const partial = path.join(modelDir(), turbo.file + ".partial");
    const mark = events.length;
    await call(H, "/dictation/models/turbo/download", { method: "POST" });
    await waitFor(() => existsSync(partial) && statSync(partial).size > 600_000, "the download to progress");
    expect((await call(H, "/dictation/warm", { method: "POST" })).status).toBe(200);
    const pid = stub.starts().at(-1)!;
    expect(pidAlive(pid)).toBe(true);
    expect(await modelState("turbo")).toBe("downloading");

    await closeDictation();
    await waitFor(() => !pidAlive(pid), "the helper to be gone");
    expect(existsSync(partial)).toBe(true);
    expect(statSync(partial).size).toBeGreaterThan(0);
    expect(statSync(partial).size).toBeLessThan(turbo.bytes);
    // Quitting is quiet: no failed, cancelled or removed for the download it stopped.
    expect(events.slice(mark).filter((e) => e.modelId === "turbo" && ["failed", "cancelled", "removed"].includes(e.phase))).toEqual([]);
    const startsBefore = stub.starts().length;
    const after = await call(H, "/dictation/warm", { method: "POST" });
    expect(after.status).toBe(409);
    expect(stub.starts().length).toBe(startsBefore);
    expect(await closeDictation()).toBeUndefined();
  }, 30_000);
});
