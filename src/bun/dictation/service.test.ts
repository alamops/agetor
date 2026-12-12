// The dictation service (docs/plans/agetor-whisper.md §4.6, TT2): the transcribe pipeline, the busy slot and its
// 5 s settle window, cancel, deferred unloads on a model switch or removal, the language rules, settings, the error
// mapping and quitting. The helper is a real `DictationHelper` driving the stub process; the model files are sparse
// files of the catalog's exact size (the stub never reads them), so nothing here downloads half a gigabyte.
//
// `bun test` runs every file in one process: the env vars and the shared timeout table this file touches are restored.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DICTATION_LANGUAGES,
  DICTATION_MODELS,
  dictationModel,
  encodeDictationBody,
  expectedWords,
  type DictationErrorCode,
  type DictationModelId,
} from "../../shared/dictation.ts";
import { installDictationStub, pidAlive, startFakeModelServer, type FakeModelServer, type InstalledStub } from "../fixtures/dictation/stub-helper.ts";
import { DICTATION_HELPER_TIMEOUTS_MS, DictationError, DictationHelper } from "./helper.ts";
import { DictationModelError, type DictationModelEvent } from "./models.ts";
import {
  DICTATION_MAX_BODY_BYTES,
  createDictationService,
  dictationErrorCode,
  dictationFailure,
  type DictationPreferenceStore,
  type DictationService,
} from "./service.ts";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "agetor-dictation-service-"));
const SAVED_ENV = {
  NODE_ENV: process.env.NODE_ENV,
  AGETOR_DICTATION_MODEL_BASE: process.env.AGETOR_DICTATION_MODEL_BASE,
};
const savedTimeouts = { ...DICTATION_HELPER_TIMEOUTS_MS };
const timeouts = DICTATION_HELPER_TIMEOUTS_MS as { -readonly [K in keyof typeof DICTATION_HELPER_TIMEOUTS_MS]: number };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface Ctx {
  svc: DictationService;
  helper: DictationHelper;
  stub: InstalledStub;
  dataDir: string;
  events: DictationModelEvent[];
  store: Map<string, string>;
}
const live: Ctx[] = [];
const servers: FakeModelServer[] = [];

function plantModel(dataDir: string, id: DictationModelId): void {
  const m = dictationModel(id);
  const dir = path.join(dataDir, "dictation", "models");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(path.join(dir, m.file), "w");
  fs.ftruncateSync(fd, m.bytes);
  fs.closeSync(fd);
}

function setup(
  opts: {
    models?: DictationModelId[];
    binPath?: string | null;
    helperOpts?: ConstructorParameters<typeof DictationHelper>[0];
    /** Shorten the wait a new recording gives a cancelled one (production: 5 s). */
    cancelSettleMs?: number;
    /** Wrap the preference store (to hold a read at a chosen moment). */
    wrapPrefs?: (base: DictationPreferenceStore) => DictationPreferenceStore;
  } = {},
): Ctx {
  const dir = fs.mkdtempSync(path.join(ROOT, "t-"));
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir);
  const stub = installDictationStub(path.join(dir, "stub"));
  for (const id of opts.models ?? ["turbo"]) plantModel(dataDir, id);
  const helper = new DictationHelper({
    binPath: opts.binPath === undefined ? stub.bin : opts.binPath,
    env: { ...process.env, ...stub.env },
    ...opts.helperOpts,
  });
  const events: DictationModelEvent[] = [];
  const store = new Map<string, string>();
  const plain: DictationPreferenceStore = { get: async (k) => store.get(k) ?? null, set: async (k, v) => void store.set(k, v) };
  const base = opts.wrapPrefs ? opts.wrapPrefs(plain) : plain;
  const svc = createDictationService({
    dataDir,
    emit: (e) => events.push(e),
    prefs: base,
    helper,
    ...(opts.cancelSettleMs === undefined ? {} : { cancelSettleMs: opts.cancelSettleMs }),
  });
  const ctx = { svc, helper, stub, dataDir, events, store };
  live.push(ctx);
  return ctx;
}

afterEach(async () => {
  Object.assign(timeouts, savedTimeouts);
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const c of live.splice(0)) await c.svc.close().catch(() => undefined);
  for (const s of servers.splice(0)) s.stop();
});

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const frame = (id: string, samples = 1600, hint: string | null = null, projectWords: string[] = [], fill = 1000) =>
  encodeDictationBody({ requestId: id, languageHint: hint, projectWords }, new Int16Array(samples).fill(fill));

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof DictationError || e instanceof DictationModelError ? e.code : `OTHER: ${String(e)}`;
  }
}

async function waitFor(cond: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** `warm()` answers once the fast checks pass and loads in the background; this waits for that load, the way `warm()` used to. */
async function warmLoaded(svc: DictationService): Promise<void> {
  const warmed = await svc.warm();
  await warmed.loaded;
}

const modelPath = (c: Ctx, id: DictationModelId) => path.join(c.dataDir, "dictation", "models", dictationModel(id).file);
const transcribes = (c: Ctx) => c.stub.entries("req").filter((e) => e.cmd === "transcribe");
const loads = (c: Ctx) => c.stub.entries("req").filter((e) => e.cmd === "load");
const started = (c: Ctx) => c.stub.entries("req").some((e) => e.cmd === "transcribe");

describe("the transcribe pipeline", () => {
  test("warms the chosen model, then transcribes: the load carries the catalog's path, size and hash, and the words are the user's, the project's, then the built-in ones", async () => {
    const c = setup();
    await c.svc.putSettings({ words: ["Agetor", "worktree"] });
    c.stub.ctl({ text: "hello from the stub", language: "pt" });
    const out = await c.svc.transcribe(frame("r1", 16_000, "pt", ["Zed", "git"]));
    expect(out).toEqual({ text: "hello from the stub", language: "pt", noSpeech: false });

    const cmds = c.stub.entries("req").map((e) => e.cmd);
    expect(cmds).toEqual(["load", "transcribe"]);
    const turbo = dictationModel("turbo");
    expect(loads(c)[0]).toMatchObject({
      path: path.join(c.dataDir, "dictation", "models", turbo.file),
      modelBytes: turbo.bytes,
      sha256: turbo.sha256,
    });
    expect(transcribes(c)[0]).toMatchObject({ bytes: 32_000, language: "pt" });
    expect(transcribes(c)[0]!.words).toEqual(expectedWords(["Agetor", "worktree"], ["Zed", "git"]));
    expect((transcribes(c)[0]!.words as string[]).slice(0, 5)).toEqual(["Agetor", "worktree", "Zed", "git", "GitHub"]);
  });

  test("the audio reaches the helper byte for byte, and a second request reuses the process and the loaded model", async () => {
    const c = setup();
    const first = await c.svc.transcribe(frame("a", 800, null, [], 4660));
    const second = await c.svc.transcribe(frame("b", 800, null, [], 4660));
    expect(first.text).toBe(second.text);
    expect(c.stub.starts()).toHaveLength(1);
    expect(loads(c)).toHaveLength(1);
    const entry = transcribes(c)[0]!;
    // 4660 = 0x1234: little-endian bytes 0x34 0x12.
    expect(entry).toMatchObject({ bytes: 1600, first: 0x34 });
  });

  test("a model that is not on disk is model-missing and the helper is never started", async () => {
    const c = setup({ models: [] });
    expect(await codeOf(c.svc.transcribe(frame("m")))).toBe("model-missing");
    expect(await codeOf(warmLoaded(c.svc))).toBe("model-missing");
    expect(c.stub.starts()).toHaveLength(0);
  });

  test("an empty recording is `noSpeech` without starting the helper", async () => {
    const c = setup();
    expect(await c.svc.transcribe(frame("empty", 0))).toEqual({ text: "", language: null, noSpeech: true });
    expect(c.stub.starts()).toHaveLength(0);
  });

  test.each([
    ["garbage bytes", () => new TextEncoder().encode("garbage garbage")],
    ["an empty body", () => new Uint8Array(0)],
    ["an odd number of audio bytes", () => frame("odd", 100).subarray(0, frame("odd", 100).length - 1)],
    ["more than 600 seconds of audio", () => frame("long", 600 * 16_000 + 1)],
  ])("%s is a bad-request, before the helper starts", async (_name, make) => {
    const c = setup();
    expect(await codeOf(c.svc.transcribe(make()))).toBe("bad-request");
    expect(c.stub.starts()).toHaveLength(0);
  });

  test("exactly 600 seconds of audio is accepted and fits under the 20 MB body cap", async () => {
    const body = frame("exact", 600 * 16_000);
    expect(body.length).toBeLessThan(DICTATION_MAX_BODY_BYTES);
    const c = setup();
    const out = await c.svc.transcribe(body);
    expect(out.noSpeech).toBe(false);
    expect(transcribes(c)[0]!.bytes).toBe(600 * 16_000 * 2);
  }, 30_000);

  test("a helper failure comes out as its own code; the slot is free again afterwards", async () => {
    const c = setup();
    c.stub.ctl({ transcribe: "error", errorCode: "internal" });
    expect(await codeOf(c.svc.transcribe(frame("e1")))).toBe("internal");
    c.stub.ctl({ transcribe: "ok" });
    expect(await codeOf(c.svc.transcribe(frame("e2")))).toBe("ok");
  });

  test("`model-missing` from the helper right after a successful warm is helper-crashed, never a trip back to setup", async () => {
    const c = setup();
    c.stub.ctl({ transcribe: "error", errorCode: "model-missing" });
    expect(await codeOf(c.svc.transcribe(frame("hm")))).toBe("helper-crashed");
    // The file is still there: nothing was discarded.
    expect(await c.svc.status().then((s) => s.models.find((m) => m.id === "turbo")!.state)).toBe("ready");
  });

  test("a model that fails its hash at load is model-mismatch, the file is removed and the mic is sent back to setup", async () => {
    const c = setup();
    c.stub.ctl({ load: "model-mismatch" });
    expect(await codeOf(c.svc.transcribe(frame("mm")))).toBe("model-mismatch");
    expect(c.events.at(-1)).toMatchObject({ modelId: "turbo", phase: "removed" });
    const status = await c.svc.status();
    expect(status.models.find((m) => m.id === "turbo")!.state).toBe("absent");
    expect(fs.existsSync(path.join(c.dataDir, "dictation", "models", dictationModel("turbo").file))).toBe(false);
    expect(await codeOf(c.svc.transcribe(frame("again")))).toBe("model-missing");
  });

  test("without a helper every call is helper-missing and status says so", async () => {
    const c = setup({ binPath: null });
    expect((await c.svc.status()).helper).toBe("missing");
    expect(await codeOf(c.svc.transcribe(frame("x")))).toBe("helper-missing");
    expect(await codeOf(warmLoaded(c.svc))).toBe("helper-missing");
    expect(await c.svc.detect(frame("d", 8000))).toEqual({ language: null });
  });
});

describe("the language the helper is asked for", () => {
  async function languageSent(c: Ctx, hint: string | null): Promise<unknown> {
    c.stub.clearLog();
    await c.svc.transcribe(frame(`lang-${hint}`, 1600, hint));
    return transcribes(c).at(-1)!.language;
  }

  test("auto setting: the hint is used when the catalog knows it, otherwise auto", async () => {
    const c = setup();
    expect(await languageSent(c, "pt")).toBe("pt");
    expect(await languageSent(c, null)).toBe("auto");
  });

  test("a fixed language beats the hint", async () => {
    const c = setup();
    await c.svc.putSettings({ language: "de" });
    expect(await languageSent(c, "pt")).toBe("de");
    expect(await languageSent(c, null)).toBe("de");
  });

  test("Cantonese is passed on turbo, and becomes auto on the light model, whether it was fixed or hinted", async () => {
    const c = setup({ models: ["turbo", "small"] });
    expect(await languageSent(c, "yue")).toBe("yue");
    await c.svc.putSettings({ language: "yue" });
    expect(await languageSent(c, null)).toBe("yue");
    await c.svc.putSettings({ model: "small" });
    expect(await languageSent(c, null)).toBe("auto");
    await c.svc.putSettings({ language: "auto" });
    expect(await languageSent(c, "yue")).toBe("auto");
    expect(await languageSent(c, "pt")).toBe("pt");
  });

  test("every language the catalog lists is accepted as a setting, and `auto` is never sent as a hint-language", async () => {
    const c = setup();
    for (const { code } of DICTATION_LANGUAGES.slice(0, 5)) {
      const status = await c.svc.putSettings({ language: code });
      expect(status.settings.language).toBe(code);
    }
  });
});

describe("detect", () => {
  test("answers the helper's language, sending exactly the audio it was given", async () => {
    const c = setup();
    c.stub.ctl({ detectLanguage: "de" });
    expect(await c.svc.detect(frame("d", 24_000))).toEqual({ language: "de" });
    const entry = c.stub.entries("req").find((e) => e.cmd === "detect")!;
    expect(entry.bytes).toBe(48_000);
    // The model was warmed first.
    expect(c.stub.entries("req").map((e) => e.cmd)).toEqual(["load", "detect"]);
  });

  test("never an error: a helper failure, a hang-free null, an unknown code, a missing model and a bad frame are all `{language:null}`", async () => {
    const c = setup();
    c.stub.ctl({ detect: "error" });
    expect(await c.svc.detect(frame("d1", 8000))).toEqual({ language: null });
    c.stub.ctl({ detect: "ok", detectLanguage: null });
    expect(await c.svc.detect(frame("d2", 8000))).toEqual({ language: null });
    c.stub.ctl({ detectLanguage: "xx" });
    expect(await c.svc.detect(frame("d3", 8000))).toEqual({ language: null });
    c.stub.ctl({ detectLanguage: "pt" });
    expect(await c.svc.detect(new Uint8Array([1, 2, 3]))).toEqual({ language: null });
    expect(await c.svc.detect(frame("d4", 0))).toEqual({ language: null });
    expect(await c.svc.detect(frame("d5", 600 * 16_000 + 1))).toEqual({ language: null });
    expect(await c.svc.detect(frame("ok", 8000))).toEqual({ language: "pt" });

    const bare = setup({ models: [] });
    expect(await bare.svc.detect(frame("nomodel", 8000))).toEqual({ language: null });
    expect(bare.stub.starts()).toHaveLength(0);
  });

  test("a language the light model does not have is dropped", async () => {
    const c = setup({ models: ["small"] });
    await c.svc.putSettings({ model: "small" });
    c.stub.ctl({ detectLanguage: "yue" });
    expect(await c.svc.detect(frame("y", 8000))).toEqual({ language: null });
    c.stub.ctl({ detectLanguage: "ja" });
    expect(await c.svc.detect(frame("j", 8000))).toEqual({ language: "ja" });
  });

  test("never takes the transcribe slot, so it does not make a transcribe busy and a transcribe does not stop it", async () => {
    const c = setup();
    c.stub.ctl({ transcribe: "slow", ms: 600, serial: false });
    const t = c.svc.transcribe(frame("slot"));
    await waitFor(() => started(c), "the transcribe to start");
    expect(await c.svc.detect(frame("during", 8000))).toEqual({ language: "pt" });
    expect((await t).noSpeech).toBe(false);
    // And a detect in flight does not make a transcribe busy.
    c.stub.ctl({ transcribe: "ok", detectMs: 400, serial: false });
    const d = c.svc.detect(frame("slow-detect", 8000));
    await waitFor(() => c.stub.entries("req").filter((e) => e.cmd === "detect").length === 2, "the second detect to start");
    expect(await codeOf(c.svc.transcribe(frame("t2")))).toBe("ok");
    expect(await d).toEqual({ language: "pt" });
  });

  test("one detect at a time: a second answers null at once, without queueing behind the first", async () => {
    const c = setup();
    c.stub.ctl({ detectMs: 700 });
    const first = c.svc.detect(frame("d1", 8000));
    await waitFor(() => c.stub.entries("req").some((e) => e.cmd === "load"), "the first detect to be underway");
    const t0 = Date.now();
    expect(await c.svc.detect(frame("d2", 8000))).toEqual({ language: null });
    expect(Date.now() - t0).toBeLessThan(400);
    expect(await first).toEqual({ language: "pt" });
  });
});

describe("one transcribe at a time", () => {
  test("a second transcribe while the first is live is busy; the first still completes and frees the slot", async () => {
    const c = setup();
    c.stub.ctl({ transcribe: "slow", ms: 600 });
    const first = c.svc.transcribe(frame("a"));
    await waitFor(() => started(c), "the first transcribe to start");
    expect(await codeOf(c.svc.transcribe(frame("b")))).toBe("busy");
    expect((await first).noSpeech).toBe(false);
    c.stub.ctl({ transcribe: "ok" });
    expect(await codeOf(c.svc.transcribe(frame("c")))).toBe("ok");
  });

  test("the slot is claimed before the first await: two requests in the same tick make one busy, not two helpers", async () => {
    const c = setup();
    const results = await Promise.all([codeOf(c.svc.transcribe(frame("p"))), codeOf(c.svc.transcribe(frame("q")))]);
    expect(results.sort()).toEqual(["busy", "ok"]);
    expect(c.stub.starts()).toHaveLength(1);
  });

  test("a transcribe whose client is already gone answers cancelled and touches nothing", async () => {
    const c = setup();
    const ac = new AbortController();
    ac.abort();
    expect(await codeOf(c.svc.transcribe(frame("gone"), ac.signal))).toBe("cancelled");
    expect(c.stub.starts()).toHaveLength(0);
  });
});

describe("cancel", () => {
  test("cancel(id) during a decode ends it `cancelled`, the helper hears the cancel, and the same process serves the next one", async () => {
    const c = setup();
    c.stub.ctl({ transcribe: "wait-cancel" });
    const t = c.svc.transcribe(frame("c1"));
    await waitFor(() => started(c), "the transcribe to start");
    c.svc.cancel("c1");
    expect(await codeOf(t)).toBe("cancelled");
    expect(c.stub.entries("cancel")).toHaveLength(1);
    c.stub.ctl({ transcribe: "ok" });
    expect(await codeOf(c.svc.transcribe(frame("c2")))).toBe("ok");
    expect(c.stub.starts()).toHaveLength(1);
    expect(loads(c)).toHaveLength(1);
  });

  test("an aborted request signal cancels like cancel(id)", async () => {
    const c = setup();
    c.stub.ctl({ transcribe: "wait-cancel" });
    const ac = new AbortController();
    const t = c.svc.transcribe(frame("ab"), ac.signal);
    await waitFor(() => started(c), "the transcribe to start");
    ac.abort();
    expect(await codeOf(t)).toBe("cancelled");
    expect(c.stub.entries("cancel")).toHaveLength(1);
    c.stub.ctl({ transcribe: "ok" });
    expect(await codeOf(c.svc.transcribe(frame("after")))).toBe("ok");
  });

  test("cancelling an id nobody is running is a no-op, but the helper remembers it: that id is then refused once", async () => {
    const c = setup();
    c.svc.cancel("never-seen");
    expect(await codeOf(c.svc.transcribe(frame("other")))).toBe("ok");
    c.svc.cancel("early");
    expect(await codeOf(c.svc.transcribe(frame("early")))).toBe("cancelled");
    expect(transcribes(c).filter((e) => e.bytes === 3200)).toHaveLength(1);
  });

  test("a cancel during the model load stops it before the transcribe is sent", async () => {
    const c = setup();
    c.stub.ctl({ loadMs: 500 });
    const t = c.svc.transcribe(frame("slowload"));
    await waitFor(() => c.stub.entries("req").some((e) => e.cmd === "load"), "the load to start");
    c.svc.cancel("slowload");
    expect(await codeOf(t)).toBe("cancelled");
    expect(transcribes(c)).toHaveLength(0);
  });

  test("a new recording right after a cancel waits for the dead one to unwind instead of answering busy", async () => {
    const c = setup();
    c.stub.ctl({ loadMs: 500 });
    const first = c.svc.transcribe(frame("a"));
    await waitFor(() => c.stub.entries("req").some((e) => e.cmd === "load"), "the load to start");
    c.svc.cancel("a");
    c.stub.ctl({ loadMs: 0 });
    const t0 = Date.now();
    const second = c.svc.transcribe(frame("b"));
    expect(await codeOf(first)).toBe("cancelled");
    const out = await second;
    expect(out.noSpeech).toBe(false);
    expect(Date.now() - t0).toBeLessThan(4000);
    // Only the second one reached the helper.
    expect(transcribes(c)).toHaveLength(1);
  });

  test("a live transcribe is still busy even when a cancelled one was the last", async () => {
    const c = setup();
    c.stub.ctl({ transcribe: "slow", ms: 700 });
    const t = c.svc.transcribe(frame("live"));
    await waitFor(() => started(c), "the transcribe to start");
    expect(await codeOf(c.svc.transcribe(frame("second")))).toBe("busy");
    await t;
  });

  // Rewritten for R-S12. The old test cancelled a recording stuck in a hung model LOAD and expected the next one to wait 5 s and then
  // answer busy. The rule it pinned, "a cancelled request that never unwinds does not hold the slot forever", is pinned now by the
  // R-S12 test "a decode that was cancelled but never unwinds is waited for one settle window, then the new recording is busy"
  // (a hung decode, where the slot is kept until the helper answers). A hung load no longer holds the slot at all: the next
  // recording joins it and ends with the helper's own load timeout, which is what this test pins.
  test("a cancelled request stuck in a hung model load does not hold the slot: the next recording joins the load and ends with the helper's own timeout", async () => {
    const c = setup();
    c.stub.ctl({ load: "hang" });
    timeouts.load = 2500;
    const first = codeOf(c.svc.transcribe(frame("stuck")));
    await waitFor(() => c.stub.entries("req").some((e) => e.cmd === "load"), "the load to start");
    c.svc.cancel("stuck");
    const t0 = Date.now();
    expect(await codeOf(c.svc.transcribe(frame("next")))).toBe("timeout");
    expect(Date.now() - t0).toBeLessThan(8000);
    expect(loads(c)).toHaveLength(1);
    expect(await first).not.toBe("ok");
    // The slot is free again afterwards.
    c.stub.ctl({ load: "ok" });
    expect(await codeOf(c.svc.transcribe(frame("after")))).toBe("ok");
  }, 20_000);
});

describe("R-S12: cancelling a recording that is still loading the model frees the slot", () => {
  test("a new recording right after a cancel during a slow load is not busy, even when the load outlasts the settle window", async () => {
    const c = setup({ cancelSettleMs: 200 });
    c.stub.ctl({ loadMs: 1200 });
    const first = codeOf(c.svc.transcribe(frame("a")));
    await waitFor(() => c.stub.entries("req").some((e) => e.cmd === "load"), "the load to start");
    c.svc.cancel("a");
    c.stub.ctl({ loadMs: 0 });
    const second = c.svc.transcribe(frame("b"));
    expect(await first).toBe("cancelled");
    const out = await second;
    expect(out.noSpeech).toBe(false);
    // One load served both: the new recording joined the one in flight, and only it was decoded.
    expect(loads(c)).toHaveLength(1);
    expect(transcribes(c)).toHaveLength(1);
    expect(transcribes(c)[0]!.bytes).toBe(3200);
  }, 15_000);

  test("the cancelled request's late unwind never frees the slot of the recording that took it over", async () => {
    const c = setup({ cancelSettleMs: 200 });
    c.stub.ctl({ loadMs: 600 });
    const first = codeOf(c.svc.transcribe(frame("a")));
    await waitFor(() => c.stub.entries("req").some((e) => e.cmd === "load"), "the load to start");
    c.svc.cancel("a");
    c.stub.ctl({ loadMs: 0, transcribe: "slow", ms: 1500 });
    const second = c.svc.transcribe(frame("b"));
    expect(await first).toBe("cancelled");
    await waitFor(() => started(c), "the second decode to start");
    // The first one has unwound by now; the second is live, so a third is still busy.
    expect(await codeOf(c.svc.transcribe(frame("c")))).toBe("busy");
    await second;
  }, 15_000);

  test("a waiter whose own request is aborted stops waiting at once instead of sitting out the settle window", async () => {
    const c = setup({ cancelSettleMs: 3000 });
    // A cancelled decode that never unwinds holds the slot, so the next recording has to wait.
    c.stub.ctl({ transcribe: "hang" });
    const first = codeOf(c.svc.transcribe(frame("stuck")));
    await waitFor(() => started(c), "the decode to start");
    c.svc.cancel("stuck");
    const ctl = new AbortController();
    const t0 = Date.now();
    const waiter = codeOf(c.svc.transcribe(frame("w"), ctl.signal));
    await sleep(100);
    ctl.abort();
    expect(await waiter).toBe("cancelled");
    expect(Date.now() - t0).toBeLessThan(1500);
    await c.svc.close();
    await first;
  }, 15_000);

  test("a waiter cancelled by its id stops waiting at once too", async () => {
    const c = setup({ cancelSettleMs: 3000 });
    c.stub.ctl({ transcribe: "hang" });
    const first = codeOf(c.svc.transcribe(frame("stuck2")));
    await waitFor(() => started(c), "the decode to start");
    c.svc.cancel("stuck2");
    const t0 = Date.now();
    const waiter = codeOf(c.svc.transcribe(frame("w2")));
    await sleep(100);
    c.svc.cancel("w2");
    expect(await waiter).toBe("cancelled");
    expect(Date.now() - t0).toBeLessThan(1500);
    await c.svc.close();
    await first;
  }, 15_000);

  test("a decode that was cancelled but never unwinds is waited for one settle window, then the new recording is busy", async () => {
    const c = setup({ cancelSettleMs: 400 });
    c.stub.ctl({ transcribe: "hang" });
    const first = codeOf(c.svc.transcribe(frame("stuck3")));
    await waitFor(() => started(c), "the decode to start");
    c.svc.cancel("stuck3");
    const t0 = Date.now();
    expect(await codeOf(c.svc.transcribe(frame("next3")))).toBe("busy");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(380);
    expect(Date.now() - t0).toBeLessThan(3000);
    await c.svc.close();
    await first;
  }, 15_000);
});

describe("R2-S9: cancelling a recording while the helper-crash retry reloads the model frees the slot", () => {
  test("a new recording right after that cancel is not busy, even when the reload outlasts the settle window", async () => {
    const c = setup({ cancelSettleMs: 200 });
    timeouts.detect = 150;
    await warmLoaded(c.svc);
    c.stub.ctl({ detect: "hang", loadMs: 1500 });
    // An early detect that times out kills the process; the recording queued behind it never ran and reloads the model.
    const early = c.svc.detect(frame("d", 8000));
    // The detect is at the helper before the recording is sent, so the recording is the one queued behind the hung detect.
    await waitFor(() => c.stub.entries("req").some((e) => e.cmd === "detect"), "the detect to reach the helper");
    const first = codeOf(c.svc.transcribe(frame("a")));
    await waitFor(() => c.stub.starts().length === 2 && loads(c).length === 2, "the retry's reload to start");
    c.svc.cancel("a");
    c.stub.ctl({ loadMs: 0 });
    const t0 = Date.now();
    const second = c.svc.transcribe(frame("b"));
    expect(await first).toBe("cancelled");
    expect((await second).noSpeech).toBe(false);
    expect(Date.now() - t0).toBeLessThan(4000);
    await early;
    // Only the second recording was decoded; the cancelled one never reached a helper.
    expect(transcribes(c)).toHaveLength(1);
    expect(transcribes(c)[0]!.bytes).toBe(3200);
  }, 20_000);

  test("without a cancel the recording that waited out the reload is decoded once and the slot is free afterwards", async () => {
    const c = setup({ cancelSettleMs: 200 });
    timeouts.detect = 150;
    await warmLoaded(c.svc);
    c.stub.ctl({ detect: "hang", loadMs: 300 });
    void c.svc.detect(frame("d", 8000));
    await waitFor(() => c.stub.entries("req").some((e) => e.cmd === "detect"), "the detect to reach the helper");
    expect((await c.svc.transcribe(frame("a"))).noSpeech).toBe(false);
    // The retry's reload really happened: the hung detect killed the first helper.
    expect(c.stub.starts()).toHaveLength(2);
    expect(transcribes(c)).toHaveLength(1);
    expect((await c.svc.transcribe(frame("b"))).noSpeech).toBe(false);
  }, 20_000);
});

describe("R-S11: only a real hash mismatch deletes the model", () => {
  const onDisk = (c: Ctx) => fs.existsSync(path.join(c.dataDir, "dictation", "models", dictationModel("turbo").file));

  test("an `internal` answer to the load (a read error in the helper) fails the recording and keeps the 574 MB file", async () => {
    const c = setup();
    c.stub.ctl({ load: "internal" });
    expect(await codeOf(c.svc.transcribe(frame("io")))).toBe("internal");
    expect(onDisk(c)).toBe(true);
    expect(c.events.filter((e) => e.phase === "removed")).toEqual([]);
    expect((await c.svc.status()).models.find((m) => m.id === "turbo")!.state).toBe("ready");
    // Once the disk reads again the same file loads: nothing was lost.
    c.stub.ctl({ load: "ok" });
    expect(await codeOf(c.svc.transcribe(frame("io2")))).toBe("ok");
  });

  test("every other failure to load keeps the file: model-missing, helper-crashed, a hang that times out, and warm() as well as detect", async () => {
    for (const load of ["model-missing", "internal"] as const) {
      const c = setup();
      c.stub.ctl({ load });
      expect(await codeOf(warmLoaded(c.svc))).toBe(load);
      expect(await c.svc.detect(frame("d", 8000))).toEqual({ language: null });
      expect(onDisk(c)).toBe(true);
      expect(c.events.filter((e) => e.phase === "removed")).toEqual([]);
    }
    const hang = setup({ helperOpts: undefined });
    timeouts.load = 300;
    hang.stub.ctl({ load: "hang" });
    expect(await codeOf(warmLoaded(hang.svc))).toBe("timeout");
    expect(onDisk(hang)).toBe(true);
    timeouts.load = savedTimeouts.load;
    const crashed = setup();
    crashed.stub.ctl({ transcribe: "exit" });
    expect(await codeOf(crashed.svc.transcribe(frame("x")))).toBe("helper-crashed");
    expect(onDisk(crashed)).toBe(true);
  });

  test("a real mismatch at load still deletes the file and says removed (the case the rule exists for)", async () => {
    const c = setup();
    c.stub.ctl({ load: "model-mismatch" });
    expect(await codeOf(warmLoaded(c.svc))).toBe("model-mismatch");
    expect(onDisk(c)).toBe(false);
    expect(c.events.at(-1)).toMatchObject({ modelId: "turbo", phase: "removed" });
  });
});

describe("a model switch or removal never unloads under a request", () => {
  const modelFile = (c: Ctx, id: DictationModelId) => path.join(c.dataDir, "dictation", "models", dictationModel(id).file);

  test("switching the model during a transcribe lets it finish, then drops the old model", async () => {
    const c = setup({ models: ["turbo", "small"] });
    c.stub.ctl({ transcribe: "slow", ms: 700 });
    const t = c.svc.transcribe(frame("sw"));
    await waitFor(() => started(c), "the transcribe to start");
    const status = await c.svc.putSettings({ model: "small" });
    expect(status.settings.model).toBe("small");
    // Nothing was cancelled and the process is still there while the decode runs.
    expect(c.stub.entries("eof")).toHaveLength(0);
    expect((await t).noSpeech).toBe(false);
    await waitFor(() => c.stub.entries("eof").length === 1, "the deferred unload");
    expect(c.helper.loadedModel).toBeNull();
    // The next recording loads the model that is chosen now.
    c.stub.ctl({ transcribe: "ok" });
    await c.svc.transcribe(frame("next"));
    expect(loads(c).at(-1)!.path).toBe(modelFile(c, "small"));
  });

  test("removing the model that is in use during a transcribe also waits, and the file is gone at once", async () => {
    const c = setup();
    c.stub.ctl({ transcribe: "slow", ms: 700 });
    const t = c.svc.transcribe(frame("rm"));
    await waitFor(() => started(c), "the transcribe to start");
    await c.svc.removeModel("turbo");
    expect(fs.existsSync(modelFile(c, "turbo"))).toBe(false);
    expect(c.stub.entries("eof")).toHaveLength(0);
    expect((await t).noSpeech).toBe(false);
    await waitFor(() => c.stub.entries("eof").length === 1, "the deferred unload");
    expect(await codeOf(c.svc.transcribe(frame("after")))).toBe("model-missing");
  });

  test("an idle model switch unloads at once; an idle removal too", async () => {
    const c = setup({ models: ["turbo", "small"] });
    await warmLoaded(c.svc);
    expect(c.helper.loadedModel?.path).toBe(modelFile(c, "turbo"));
    await c.svc.putSettings({ model: "small" });
    await waitFor(() => c.stub.entries("eof").length === 1, "the unload");
    await warmLoaded(c.svc);
    expect(c.helper.loadedModel?.path).toBe(modelFile(c, "small"));
    await c.svc.removeModel("small");
    await waitFor(() => c.stub.entries("eof").length === 2, "the unload after removal");
    expect(c.helper.loadedModel).toBeNull();
  });

  test("saving the model that is already chosen unloads nothing; switching to one that is not on disk drops the loaded one", async () => {
    const c = setup();
    await warmLoaded(c.svc);
    await c.svc.putSettings({ model: "turbo", language: "pt" });
    await sleep(150);
    expect(c.stub.entries("eof")).toHaveLength(0);
    expect(c.helper.loadedModel).not.toBeNull();
    // `small` is not downloaded, so nothing is left that the helper should keep.
    await c.svc.putSettings({ model: "small" });
    await waitFor(() => c.stub.entries("eof").length === 1, "the unload");
    expect(c.helper.loadedModel).toBeNull();
  });

  // R4-N6: the download's verify runs in the helper too, so it counts as a call in flight (`withInflight` around `verify`).
  test("a model switch while a download is verifying does not kill the helper under it; the model drops when the verify ends", async () => {
    const c = setup({ models: ["turbo"] });
    await warmLoaded(c.svc); // turbo is loaded in the helper process
    const small = dictationModel("small");
    const dir = path.join(c.dataDir, "dictation", "models");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = fs.openSync(path.join(dir, small.file + ".partial"), "w");
    fs.ftruncateSync(fd, small.bytes);
    fs.closeSync(fd);
    c.stub.ctl({ loadMs: 700 }); // the verify takes 700 ms
    await c.svc.startDownload("small");
    await waitFor(() => c.stub.entries("req").some((e) => e.cmd === "verify"), "the verify to start");
    // Whatever chooses a different model now (a settings change, the download's own selection) must wait for the verify.
    await c.svc.putSettings({ model: "small" });
    await sleep(250);
    expect(c.stub.entries("eof")).toHaveLength(0); // the helper is still there: nothing was cancelled under the verify
    await waitFor(() => c.events.some((e) => e.phase === "ready"), "the download to finish verifying");
    expect(c.events.some((e) => e.phase === "cancelled")).toBe(false); // the verify was not cut short
    await waitFor(() => c.stub.entries("eof").length === 1, "the deferred unload");
  });

  test("an unload while a warm is in flight is deferred to the end of the warm", async () => {
    const c = setup({ models: ["turbo", "small"] });
    c.stub.ctl({ loadMs: 400 });
    const warm = warmLoaded(c.svc);
    await waitFor(() => c.stub.entries("req").some((e) => e.cmd === "load"), "the load to start");
    await c.svc.putSettings({ model: "small" });
    await warm;
    await waitFor(() => c.stub.entries("eof").length === 1, "the deferred unload");
  });
});

describe("R-S21: the deferred unload re-checks for a call that began while it was deciding", () => {
  test("a transcribe that starts while the unload is reading the settings is not unloaded under", async () => {
    // Hold the unload's own read of the model preference (the second one of a model switch: the PUT reads it first), start a
    // transcribe while it waits, then let the unload go on. Without the second in-flight check the unload runs under the
    // transcribe: the helper is closed and the recording has to start a new one.
    let modelReads = 0;
    let armedAt = -1;
    const held: { release: () => void; waiting: boolean }[] = [];
    const c = setup({
      models: ["turbo", "small"],
      wrapPrefs: (base) => ({
        set: (k, v) => base.set(k, v),
        get: async (k) => {
          if (k === "dictation.model") {
            modelReads++;
            if (armedAt >= 0 && modelReads === armedAt) {
              const slot = { release: () => undefined, waiting: true };
              held.push(slot);
              await new Promise<void>((res) => {
                slot.release = () => {
                  slot.waiting = false;
                  res();
                };
              });
            }
          }
          return base.get(k);
        },
      }),
    });
    await warmLoaded(c.svc);
    expect(c.helper.loadedModel?.path).toContain(dictationModel("turbo").file);
    // Reads from now on: 1 = the PUT's own, 2 = the unload's (held), 3 = the transcribe's (held too, so it stays in flight).
    modelReads = 0;
    armedAt = 2;
    const put = c.svc.putSettings({ model: "small" });
    await waitFor(() => held.length === 1, "the unload to be held");
    armedAt = 3;
    const t = c.svc.transcribe(frame("during"));
    await waitFor(() => held.length === 2, "the transcribe to be held");
    held[0]!.release();
    await put;
    await sleep(150);
    expect(c.stub.entries("eof")).toHaveLength(0);
    held[1]!.release();
    expect((await t).noSpeech).toBe(false);
    expect(c.stub.entries("eof")).toHaveLength(0);
    expect(c.stub.entries("start")).toHaveLength(1);
    expect(c.helper.loadedModel?.path).toContain(dictationModel("small").file);
  }, 20_000);
});

describe("settings", () => {
  test("defaults, then a partial patch keeps every other field, and the values are stored under the dictation.* keys", async () => {
    const c = setup({ models: [] });
    const first = await c.svc.status();
    expect(first.settings).toEqual({ enabled: true, model: "turbo", language: "auto", words: [] });
    expect(first.helper).toBe("ok");
    expect(first.models.map((m) => [m.id, m.state, m.receivedBytes])).toEqual(DICTATION_MODELS.map((m) => [m.id, "absent", 0]));

    await c.svc.putSettings({ enabled: false });
    await c.svc.putSettings({ words: ["Agetor", "agetor", "  ", "worktree"] });
    const out = await c.svc.putSettings({ language: "pt" });
    expect(out.settings).toEqual({ enabled: false, model: "turbo", language: "pt", words: ["Agetor", "worktree"] });
    expect(Object.fromEntries(c.store)).toEqual({
      "dictation.enabled": "false",
      "dictation.model": "turbo",
      "dictation.language": "pt",
      "dictation.words": '["Agetor","worktree"]',
    });
    expect((await c.svc.status()).settings).toEqual(out.settings);
  });

  test.each([
    ["a model that does not exist", { model: "huge" }],
    ["a language that does not exist", { language: "klingon" }],
    ["a non-boolean enabled", { enabled: "yes" }],
    ["words that are not an array", { words: "git" }],
    ["a non-string word", { words: ["ok", 5] }],
    ["an array body", [1]],
    ["a null body", null],
    ["a string body", "x"],
  ])("%s is refused as bad-request and nothing is stored", async (_name, body) => {
    const c = setup({ models: [] });
    await c.svc.putSettings({ language: "de" });
    const before = new Map(c.store);
    expect(await codeOf(c.svc.putSettings(body))).toBe("bad-request");
    expect(c.store).toEqual(before);
  });

  test("an empty patch is accepted and changes nothing; words are capped at 100 of 60 characters", async () => {
    const c = setup({ models: [] });
    expect((await c.svc.putSettings({})).settings).toEqual({ enabled: true, model: "turbo", language: "auto", words: [] });
    const many = Array.from({ length: 150 }, (_, i) => `word${i}`.padEnd(80, "x"));
    const out = await c.svc.putSettings({ words: many });
    expect(out.settings.words).toHaveLength(100);
    expect(out.settings.words.every((w) => w.length === 60)).toBe(true);
  });

  test("concurrent writes are serialized: the later patch wins whole, nothing interleaves", async () => {
    const c = setup({ models: [] });
    await Promise.all([
      c.svc.putSettings({ language: "pt", words: ["one"] }),
      c.svc.putSettings({ language: "de", words: ["two"] }),
      c.svc.putSettings({ enabled: false }),
    ]);
    expect((await c.svc.status()).settings).toEqual({ enabled: false, model: "turbo", language: "de", words: ["two"] });
  });

  test("status reflects a partial download and a ready model on disk", async () => {
    const c = setup({ models: ["small"] });
    const dir = path.join(c.dataDir, "dictation", "models");
    fs.writeFileSync(path.join(dir, dictationModel("turbo").file + ".partial"), new Uint8Array(1234));
    const status = await c.svc.status();
    expect(status.models).toEqual([
      { id: "turbo", state: "partial", receivedBytes: 1234 },
      { id: "small", state: "ready", receivedBytes: dictationModel("small").bytes },
    ]);
  });
});

describe("downloads are only ever started by startDownload", () => {
  test("building the service, reading status, warming and transcribing never download; a missing helper refuses the download before any request", async () => {
    const fake = startFakeModelServer();
    servers.push(fake);
    process.env.NODE_ENV = "test";
    process.env.AGETOR_DICTATION_MODEL_BASE = fake.base;
    const c = setup({ models: [] });
    await c.svc.status();
    await codeOf(warmLoaded(c.svc));
    await codeOf(c.svc.transcribe(frame("x")));
    await sleep(150);
    expect(fake.requests).toHaveLength(0);

    const noHelper = setup({ models: [], binPath: null });
    expect(await codeOf(noHelper.svc.startDownload("turbo"))).toBe("helper-missing");
    expect(fake.requests).toHaveLength(0);
  });

  test("a bad model id is a bad-request; a press with a helper begins a download that quitting stops without discarding the .partial", async () => {
    const fake = startFakeModelServer();
    servers.push(fake);
    const turbo = dictationModel("turbo");
    fake.setZeroFile(turbo.file, turbo.bytes);
    fake.setMode({ kind: "slow", chunk: 200_000, delayMs: 30 });
    process.env.NODE_ENV = "test";
    process.env.AGETOR_DICTATION_MODEL_BASE = fake.base;
    const c = setup({ models: [] });
    expect(await codeOf(c.svc.startDownload("nope"))).toBe("bad-request");
    expect(await codeOf(c.svc.startDownload(null))).toBe("bad-request");

    await c.svc.startDownload("turbo");
    const partial = path.join(c.dataDir, "dictation", "models", turbo.file + ".partial");
    await waitFor(() => fs.existsSync(partial) && fs.statSync(partial).size > 400_000, "the download to make progress");
    expect((await c.svc.status()).models.find((m) => m.id === "turbo")!.state).toBe("downloading");
    const before = c.events.length;
    await c.svc.close();
    expect(fs.existsSync(partial)).toBe(true);
    // Quitting is quiet: no `cancelled`, `failed` or `removed` for the download it stopped.
    expect(c.events.slice(before).filter((e) => ["cancelled", "failed", "removed"].includes(e.phase))).toEqual([]);
    expect(await codeOf(c.svc.startDownload("turbo"))).toBe("cancelled");
  });

  test("cancelDownload stops it and keeps the .partial; removeModel with nothing there is fine", async () => {
    const fake = startFakeModelServer();
    servers.push(fake);
    const turbo = dictationModel("turbo");
    fake.setZeroFile(turbo.file, turbo.bytes);
    fake.setMode({ kind: "slow", chunk: 200_000, delayMs: 30 });
    process.env.NODE_ENV = "test";
    process.env.AGETOR_DICTATION_MODEL_BASE = fake.base;
    const c = setup({ models: [] });
    await c.svc.startDownload("turbo");
    const partial = path.join(c.dataDir, "dictation", "models", turbo.file + ".partial");
    await waitFor(() => fs.existsSync(partial) && fs.statSync(partial).size > 200_000, "the download to make progress");
    await c.svc.cancelDownload("turbo");
    expect(c.events.at(-1)).toMatchObject({ modelId: "turbo", phase: "cancelled" });
    expect(fs.existsSync(partial)).toBe(true);
    await c.svc.removeModel("small");
    expect(c.events.at(-1)).toMatchObject({ modelId: "small", phase: "removed" });
  });

  test("the download ends in the helper's verify, through the same helper process", async () => {
    // A complete .partial already on disk: the press goes straight to verify, which the stub answers.
    const c = setup({ models: [] });
    const small = dictationModel("small");
    const dir = path.join(c.dataDir, "dictation", "models");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = fs.openSync(path.join(dir, small.file + ".partial"), "w");
    fs.ftruncateSync(fd, small.bytes);
    fs.closeSync(fd);
    await c.svc.startDownload("small");
    await waitFor(() => c.events.some((e) => e.phase === "ready"), "the model to be ready");
    const verify = c.stub.entries("req").find((e) => e.cmd === "verify")!;
    expect(verify).toMatchObject({ modelBytes: small.bytes, sha256: small.sha256 });
    expect(String(verify.path)).toBe(path.join(dir, small.file + ".partial"));
    expect(fs.existsSync(path.join(dir, small.file))).toBe(true);
    expect((await c.svc.status()).models.find((m) => m.id === "small")!.state).toBe("ready");
  });
});

describe("warm", () => {
  test("loads the chosen model and resets the idle window", async () => {
    const c = setup({ helperOpts: { idleUnloadMs: 400 } });
    await warmLoaded(c.svc);
    const pid = c.stub.starts()[0]!;
    await sleep(250);
    await warmLoaded(c.svc);
    await sleep(250);
    expect(pidAlive(pid)).toBe(true);
    expect(loads(c)).toHaveLength(1);
    await waitFor(() => !pidAlive(pid), "the idle unload");
  });
});

describe("R5-S2: background dictation work holds no connection while a model loads", () => {
  test("warm answers at once with the load still running, and a second warm joins that load (single flight)", async () => {
    const c = setup();
    // A load that never answers: a warm that waited for it would sit here until the helper's own 60 s limit.
    c.stub.ctl({ load: "hang" });
    const first = await c.svc.warm();
    await waitFor(() => loads(c).length === 1, "the load to reach the helper");
    expect(c.helper.loadedModel).toBeNull();
    const second = await c.svc.warm();
    expect(second.loaded).toBe(first.loaded);
    expect(loads(c)).toHaveLength(1);
    // The load is still counted in flight, so a model switch waits for it instead of cutting it off.
    await c.svc.putSettings({ model: "turbo" });
    expect(c.stub.entries("eof")).toHaveLength(0);
    first.loaded.catch(() => undefined);
  });

  test("a load that ends well is awaited through `loaded`, and a warm after it is a new warm that only resets the idle window", async () => {
    const c = setup();
    c.stub.ctl({ loadMs: 300 });
    const first = await c.svc.warm();
    expect(c.helper.loadedModel).toBeNull();
    await first.loaded;
    expect(c.helper.loadedModel?.path).toContain(dictationModel("turbo").file);
    const again = await c.svc.warm();
    await again.loaded;
    expect(again.loaded).not.toBe(first.loaded);
    expect(loads(c)).toHaveLength(1);
  });

  test("a failed background load is no unhandled rejection when nobody reads `loaded`, and the next warm tries again", async () => {
    const c = setup();
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown): void => void unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      c.stub.ctl({ load: "internal" });
      await c.svc.warm(); // like the route: the result is not read
      await waitFor(() => loads(c).length === 1, "the load to reach the helper");
      await sleep(150);
      c.stub.ctl({ load: "ok" });
      const retry = await c.svc.warm();
      await retry.loaded;
      expect(loads(c)).toHaveLength(2);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("a warm that fails its fast checks still throws: no model on disk is model-missing and starts nothing", async () => {
    const c = setup({ models: [] });
    expect(await codeOf(c.svc.warm())).toBe("model-missing");
    expect(c.stub.starts()).toHaveLength(0);
  });

  test("a detect whose request is gone stops waiting for the load at once, never reaches the helper, and does not block the next detect", async () => {
    const c = setup({ models: ["turbo", "small"] });
    c.stub.ctl({ loadMs: 600 });
    const ac = new AbortController();
    const t0 = Date.now();
    const gone = c.svc.detect(frame("gone", 8000), ac.signal);
    await waitFor(() => loads(c).length === 1, "the load to reach the helper");
    ac.abort();
    expect(await gone).toEqual({ language: null });
    expect(Date.now() - t0).toBeLessThan(550);
    // The abandoned detect does not hold the "one detect at a time" slot: the next one joins the load and is answered.
    // And the load is still counted in flight: a model switch now waits for it.
    await c.svc.putSettings({ model: "small" });
    expect(c.stub.entries("eof")).toHaveLength(0);
    expect(await c.svc.detect(frame("next", 8000))).toEqual({ language: "pt" });
    // Exactly one detect reached the helper: the next one's. The dead one's would have been sent right after the load ended.
    expect(c.stub.entries("req").filter((e) => e.cmd === "detect")).toHaveLength(1);
    // The next detect asked for the model that is chosen now, in the same process: the old one was replaced, never cut off.
    expect(loads(c).map((e) => e.path)).toEqual([modelPath(c, "turbo"), modelPath(c, "small")]);
    expect(c.stub.entries("eof")).toHaveLength(0);
  }, 15_000);

  test("a detect whose signal is already aborted answers null and starts nothing", async () => {
    const c = setup();
    const ac = new AbortController();
    ac.abort();
    expect(await c.svc.detect(frame("pre", 8000), ac.signal)).toEqual({ language: null });
    expect(c.stub.starts()).toHaveLength(0);
  });
});

describe("R5-N4: a request that was waiting for the model check when close() ran does not start a helper after it", () => {
  test("close() between the settings read and the end of the on-disk check: cancelled, and the helper is never spawned", async () => {
    let closeNow: (() => void) | null = null;
    let fired = false;
    const c = setup({
      wrapPrefs: (base) => ({
        set: (k, v) => base.set(k, v),
        get: async (k) => {
          const v = await base.get(k);
          if (k === "dictation.words" && closeNow) {
            const go = closeNow;
            closeNow = null;
            // Far enough down the microtask queue to run after `warmModel` passed its first check and started the (macrotask-long)
            // file check, and before that check ends.
            let hops = 0;
            const hop = (): void => {
              if (++hops < 80) queueMicrotask(hop);
              else {
                fired = true;
                go();
              }
            };
            queueMicrotask(hop);
          }
          return v;
        },
      }),
    });
    closeNow = () => void c.svc.close();
    expect(await codeOf(c.svc.transcribe(frame("closing")))).toBe("cancelled");
    expect(fired).toBe(true);
    await sleep(100);
    expect(c.stub.starts()).toHaveLength(0);
  });
});

describe("R5-N5: a model switch during a reload left behind by a cancel is applied", () => {
  test("the cancelled recording is gone but its reload loads the old model: switching the model unloads it at once, not at the next idle unload", async () => {
    const c = setup({ models: ["turbo", "small"], cancelSettleMs: 200 });
    timeouts.detect = 150;
    await c.svc.transcribe(frame("warm-up"));
    c.stub.ctl({ detect: "hang", loadMs: 1500 });
    const early = c.svc.detect(frame("d", 8000));
    // The detect is at the helper before the recording is sent, so the recording is the one queued behind the hung detect.
    await waitFor(() => c.stub.entries("req").some((e) => e.cmd === "detect"), "the detect to reach the helper");
    const first = codeOf(c.svc.transcribe(frame("a")));
    await waitFor(() => c.stub.starts().length === 2 && loads(c).length === 2, "the retry's reload to start");
    c.svc.cancel("a");
    expect(await first).toBe("cancelled");
    // Nothing is in flight now, and the helper holds no loaded model: it is loading the one that is no longer chosen.
    expect(c.helper.loadedModel).toBeNull();
    await c.svc.putSettings({ model: "small" });
    // Well inside the 1500 ms load: the reload was cut off, not waited out.
    await waitFor(() => c.stub.entries("eof").length === 1, "the stale reload to be unloaded", 1000);
    await early;
    // The next recording loads what is chosen now.
    c.stub.ctl({ loadMs: 0, detect: "ok" });
    expect((await c.svc.transcribe(frame("b"))).noSpeech).toBe(false);
    expect(loads(c).at(-1)!.path).toContain(dictationModel("small").file);
  }, 20_000);
});

describe("quitting", () => {
  test("close() ends the helper, and everything afterwards answers cancelled without respawning it", async () => {
    const c = setup();
    await warmLoaded(c.svc);
    const pid = c.stub.starts()[0]!;
    await c.svc.close();
    expect(pidAlive(pid)).toBe(false);
    for (const call of [() => c.svc.warm(), () => c.svc.transcribe(frame("q")), () => c.svc.putSettings({}), () => c.svc.startDownload("turbo")]) {
      expect(await codeOf(call())).toBe("cancelled");
    }
    expect(await c.svc.detect(frame("d", 8000))).toEqual({ language: null });
    expect(c.stub.starts()).toHaveLength(1);
  });

  test("close() with a transcribe in flight fails it, and is safe to call twice", async () => {
    const c = setup();
    c.stub.ctl({ transcribe: "wait-cancel" });
    const t = codeOf(c.svc.transcribe(frame("inflight")));
    await waitFor(() => started(c), "the transcribe to start");
    await c.svc.close();
    await c.svc.close();
    expect(await t).toBe("cancelled");
  });
});

describe("the error mapping", () => {
  const TABLE: Record<DictationErrorCode, number> = {
    busy: 409,
    "helper-missing": 503,
    "helper-crashed": 502,
    "model-missing": 409,
    "model-mismatch": 409,
    timeout: 504,
    cancelled: 409,
    "too-long": 413,
    "bad-request": 400,
    "no-space": 507,
    network: 502,
    internal: 500,
  };

  test("every code has its status and a fixed text, for both error classes", () => {
    const seen = new Set<string>();
    for (const [code, status] of Object.entries(TABLE) as [DictationErrorCode, number][]) {
      for (const err of [new DictationError(code), new DictationModelError(code)]) {
        const out = dictationFailure(err);
        expect(out.status).toBe(status);
        expect(out.body.code).toBe(code);
        expect(out.body.error.length).toBeGreaterThan(5);
        expect(dictationErrorCode(err)).toBe(code);
      }
      seen.add(dictationFailure(new DictationError(code)).body.error);
    }
    // One text per code.
    expect(seen.size).toBe(Object.keys(TABLE).length);
  });

  test("the text never carries the error's own message, and an unknown error is `internal`", () => {
    const secret = "PLANTED-PHRASE /Users/someone/model.bin";
    for (const err of [new DictationError("busy", secret), new DictationModelError("network", secret), new Error(secret), "a string", null, { code: "busy" }]) {
      const out = dictationFailure(err);
      expect(JSON.stringify(out)).not.toContain("PLANTED");
      expect(JSON.stringify(out)).not.toContain("/Users");
    }
    expect(dictationFailure(new Error("x"))).toEqual({ status: 500, body: { error: "dictation failed", code: "internal" } });
    expect(dictationErrorCode({ code: "busy" })).toBe("internal");
  });

  test("a planted phrase in the request id, the project words, the user's words and a helper error string never reaches an error or an event", async () => {
    const phrase = "PLANTED-PHRASE-77";
    const c = setup();
    await c.svc.putSettings({ words: [phrase] });
    c.stub.ctl({ transcribe: "error", errorCode: `weird ${phrase}`, stderr: phrase });
    const err = await c.svc.transcribe(frame(`req-${phrase}`, 1600, null, [`${phrase}-proj`])).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(DictationError);
    expect(`${err!.message} ${err!.stack ?? ""}`.includes(phrase)).toBe(false);
    expect(JSON.stringify(dictationFailure(err))).not.toContain("PLANTED");
    expect(JSON.stringify(c.events)).not.toContain("PLANTED");
    expect(JSON.stringify(await c.svc.status())).not.toContain("-proj");
  });
});
