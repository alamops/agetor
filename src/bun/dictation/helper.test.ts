// The dictation helper client against a stub that speaks the real helper's wire protocol
// (docs/plans/agetor-whisper.md §4.3, TT2). The stub is `src/bun/fixtures/dictation/stub-helper.ts`: a separate
// process, so every crash here is a real one (`kill -9`, a mid-request exit, EOF, a hung process).
//
// `bun test` runs every file in one process: the shared timeout table and every env var this file changes are
// restored in afterAll.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { installDictationStub, pidAlive, type InstalledStub } from "../fixtures/dictation/stub-helper.ts";
import { HELPER_TEST_SEAM_NAME, helperHasTestSeam } from "./seam-probe.ts";
import { DICTATION_HELPER_EXIT_GRACE_MS, DICTATION_HELPER_TIMEOUTS_MS, DictationError, DictationHelper, resolveDictationBinary } from "./helper.ts";

const ROOT = mkdtempSync(path.join(tmpdir(), "agetor-dictation-helper-"));
let stub: InstalledStub;
const helpers: DictationHelper[] = [];

const timeouts = DICTATION_HELPER_TIMEOUTS_MS as { -readonly [K in keyof typeof DICTATION_HELPER_TIMEOUTS_MS]: number };
const savedTimeouts = { ...DICTATION_HELPER_TIMEOUTS_MS };
const SAVED_ENV = { AGETOR_API_TOKEN: process.env.AGETOR_API_TOKEN };

const MODEL = { path: "/models/a.bin", bytes: 10, sha256: "a".repeat(64) };
const MODEL_2 = { path: "/models/b.bin", bytes: 11, sha256: "b".repeat(64) };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const sha1 = (b: Uint8Array) => createHash("sha1").update(b).digest("hex");
const pcmOf = (byte: number, n: number) => new Uint8Array(n).fill(byte);
const tx = (id: string, pcm: Uint8Array, language = "en", words: string[] = []) => ({ id, pcm, language, words });

/** The `DictationError` code a promise rejects with, "ok" when it resolves, or the unexpected error. */
async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof DictationError ? e.code : `OTHER: ${String(e)}`;
  }
}

async function waitFor(cond: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

function make(opts: ConstructorParameters<typeof DictationHelper>[0] = {}): DictationHelper {
  const h = new DictationHelper({ binPath: stub.bin, env: { ...process.env, ...stub.env }, ...opts });
  helpers.push(h);
  return h;
}

/** A helper that has the model loaded: the real one answers `model-missing` to a detect or a transcribe before a load, and so does the stub. */
async function loaded(opts: ConstructorParameters<typeof DictationHelper>[0] = {}): Promise<DictationHelper> {
  const h = make(opts);
  await h.warm(MODEL);
  return h;
}

beforeAll(() => {
  stub = installDictationStub(path.join(ROOT, "stub"));
});

afterEach(async () => {
  Object.assign(timeouts, savedTimeouts);
  for (const h of helpers.splice(0)) await h.close().catch(() => undefined);
  stub.setCtl({});
  stub.clearLog();
});

afterAll(() => {
  Object.assign(timeouts, savedTimeouts);
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(ROOT, { recursive: true, force: true });
});

describe("framing and correlation", () => {
  test("twenty concurrent transcribes start one process and each gets the answer for its own audio", async () => {
    const h = await loaded();
    const audio = Array.from({ length: 20 }, (_, i) => pcmOf(i + 1, 300_000 + i * 1000));
    const results = await Promise.all(audio.map((pcm, i) => h.transcribe(tx(`t${i}`, pcm, "en", ["w"]))));
    results.forEach((r, i) => {
      expect(r.text).toBe(`pcm:${audio[i]!.length}:${sha1(audio[i]!).slice(0, 8)}`);
      expect(r).toMatchObject({ language: "en", noSpeech: false });
    });
    expect(stub.starts()).toHaveLength(1);
    // The helper saw the frames in call order, with the exact byte counts and bytes.
    const seen = stub.entries("req").filter((e) => e.cmd === "transcribe");
    expect(seen.map((e) => e.bytes)).toEqual(audio.map((a) => a.length));
    expect(seen.map((e) => e.pcmSha1)).toEqual(audio.map(sha1));
  });

  test("a frame much larger than one pipe slice arrives intact, and the header carries language and words", async () => {
    const h = await loaded();
    const pcm = new Uint8Array(3_000_003);
    for (let i = 0; i < pcm.length; i++) pcm[i] = (i * 7 + 3) & 255;
    await h.transcribe(tx("big", pcm, "pt", ["Agetor", "ação"]));
    const [entry] = stub.entries("req").filter((e) => e.cmd === "transcribe");
    expect(entry).toMatchObject({ bytes: 3_000_003, pcmSha1: sha1(pcm), language: "pt", words: ["Agetor", "ação"] });
  });

  test("the process is started with --vad pointing at the file beside the binary", async () => {
    const h = await loaded();
    await h.detect(pcmOf(1, 20));
    expect(stub.entries("start")[0]!.argv).toEqual(["--vad", stub.vad]);
  });

  test("detect answers the language, or null when the helper heard too little", async () => {
    const h = await loaded();
    expect(await h.detect(pcmOf(1, 20))).toBe("pt");
    stub.ctl({ detectLanguage: null });
    expect(await h.detect(pcmOf(1, 20))).toBeNull();
    stub.ctl({ detectLanguage: "de" });
    expect(await h.detect(pcmOf(1, 20))).toBe("de");
  });

  test("a failed detect throws; the spawn never carries the master API token", async () => {
    process.env.AGETOR_API_TOKEN = "master-token-must-not-leak";
    const h = await loaded();
    stub.ctl({ detect: "error" });
    expect(await codeOf(h.detect(pcmOf(1, 20)))).toBe("internal");
    expect(stub.entries("start")[0]!.hasApiToken).toBe(false);
  });

  test("the helper's own answers: noSpeech and a null language pass through", async () => {
    const h = await loaded();
    stub.ctl({ text: "", noSpeech: true, language: null });
    expect(await h.transcribe(tx("n", pcmOf(0, 64)))).toEqual({ text: "", language: null, noSpeech: true });
  });
});

describe("warm, load and verify", () => {
  test("three concurrent warms make one process and one load; the same model is then skipped", async () => {
    const h = make();
    await Promise.all([h.warm(MODEL), h.warm(MODEL), h.warm(MODEL)]);
    expect(stub.starts()).toHaveLength(1);
    expect(stub.entries("req").filter((e) => e.cmd === "load")).toHaveLength(1);
    expect(h.loadedModel).toEqual(MODEL);
    await h.warm(MODEL);
    expect(stub.entries("req").filter((e) => e.cmd === "load")).toHaveLength(1);
  });

  test("a different model loads again, and the load carries the catalog path, size and hash", async () => {
    const h = make();
    await h.warm(MODEL);
    await h.warm(MODEL_2);
    const loads = stub.entries("req").filter((e) => e.cmd === "load");
    expect(loads.map((l) => [l.path, l.modelBytes, l.sha256])).toEqual([
      [MODEL.path, MODEL.bytes, MODEL.sha256],
      [MODEL_2.path, MODEL_2.bytes, MODEL_2.sha256],
    ]);
    expect(h.loadedModel).toEqual(MODEL_2);
  });

  test("verify sends a verify, not a load, and loads nothing", async () => {
    const h = make();
    await h.verify(MODEL);
    expect(stub.entries("req").map((e) => e.cmd)).toEqual(["verify"]);
    expect(h.loadedModel).toBeNull();
  });

  test.each(["model-mismatch", "model-missing"] as const)("a %s on load rejects with that code, loads nothing and the next warm retries", async (code) => {
    const h = make();
    stub.ctl({ load: code });
    expect(await codeOf(h.warm(MODEL))).toBe(code);
    expect(h.loadedModel).toBeNull();
    stub.ctl({ load: "ok" });
    await h.warm(MODEL);
    expect(h.loadedModel).toEqual(MODEL);
    expect(stub.entries("req").filter((e) => e.cmd === "load")).toHaveLength(2);
  });

  test("verify maps the helper's verdicts the same way", async () => {
    const h = make();
    stub.ctl({ verify: "model-mismatch" });
    expect(await codeOf(h.verify(MODEL))).toBe("model-mismatch");
    stub.ctl({ verify: "model-missing" });
    expect(await codeOf(h.verify(MODEL))).toBe("model-missing");
  });

  test("the stub's real hash check proves the client hands over the catalog's values", async () => {
    const file = path.join(ROOT, "tiny.bin");
    writeFileSync(file, "hello model");
    const good = { path: file, bytes: 11, sha256: createHash("sha256").update("hello model").digest("hex") };
    stub.ctl({ verifyHash: true });
    const h = make();
    await h.verify(good);
    expect(await codeOf(h.verify({ ...good, sha256: "0".repeat(64) }))).toBe("model-mismatch");
    expect(await codeOf(h.verify({ ...good, bytes: 12 }))).toBe("model-mismatch");
    expect(await codeOf(h.verify({ ...good, path: path.join(ROOT, "absent.bin") }))).toBe("model-missing");
  });
});

describe("error mapping and output that cannot be trusted", () => {
  test.each(["model-missing", "model-mismatch", "bad-request", "too-long", "busy", "internal"] as const)("the helper's `%s` is that code", async (code) => {
    const h = await loaded();
    stub.ctl({ transcribe: "error", errorCode: code });
    expect(await codeOf(h.transcribe(tx("e", pcmOf(1, 4))))).toBe(code);
  });

  test("an error string the client does not know becomes `internal`, and no message holds helper text, a path or stderr", async () => {
    const h = await loaded();
    stub.ctl({ transcribe: "error", errorCode: "weird-code /secret/path SECRET-STDERR", stderr: "SECRET-STDERR /Users/someone/model.bin" });
    const err = await h.transcribe(tx("e", pcmOf(1, 4))).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(DictationError);
    expect((err as DictationError).code).toBe("internal");
    expect((err as DictationError).message).not.toMatch(/secret|SECRET|Users|path/);
  });

  test("lines that are not JSON objects are ignored, and the answer still arrives", async () => {
    const h = await loaded();
    stub.ctl({ garbage: true });
    expect(await h.detect(pcmOf(1, 20))).toBe("pt");
    const r = await h.transcribe(tx("g", pcmOf(7, 4)));
    expect(r.text).toBe(`pcm:4:${sha1(pcmOf(7, 4)).slice(0, 8)}`);
    expect(stub.starts()).toHaveLength(1);
  });

  test("an answer that does not have the transcribe shape is `internal`", async () => {
    const h = await loaded();
    // `text` is the one thing a transcribe must carry; a stub answering a number for it is a broken helper.
    stub.ctl({ text: 5 as unknown as string });
    expect(await codeOf(h.transcribe(tx("s", pcmOf(1, 4))))).toBe("internal");
  });

  test("{id:null, error:bad-request} means the helper is exiting: everything pending fails helper-crashed, the next call restarts", async () => {
    const h = make();
    await h.warm(MODEL);
    // Not serial, so the second request reaches the helper while the first is still waiting.
    stub.ctl({ transcribe: "wait-cancel", serial: false });
    const first = codeOf(h.transcribe(tx("x1", pcmOf(1, 4))));
    await waitFor(() => stub.entries("req").some((e) => e.cmd === "transcribe"), "the first frame to reach the helper");
    stub.ctl({ transcribe: "bad-request-null-id" });
    const second = codeOf(h.transcribe(tx("x2", pcmOf(1, 4))));
    expect(await first).toBe("helper-crashed");
    // x2 was behind x1 when the process was lost, so it is run once more (R-S13); the new process answers it the same way.
    expect(await second).toBe("helper-crashed");
    expect(h.loadedModel).toBeNull();
    await waitFor(() => !pidAlive(stub.starts()[0]!), "the helper to be killed");
    stub.ctl({ transcribe: "ok", serial: undefined });
    await h.warm(MODEL);
    expect((await h.transcribe(tx("again", pcmOf(2, 4)))).text).toBe(`pcm:4:${sha1(pcmOf(2, 4)).slice(0, 8)}`);
    expect(stub.starts()).toHaveLength(3);
  });
});

describe("crashes", () => {
  test("a real kill -9 of the helper fails the pending call with helper-crashed; the next call starts a new process and reloads", async () => {
    const h = make();
    await h.warm(MODEL);
    stub.ctl({ transcribe: "wait-cancel" });
    const pending = codeOf(h.transcribe(tx("k1", pcmOf(1, 4))));
    await waitFor(() => stub.entries("req").some((e) => e.cmd === "transcribe"), "the transcribe to reach the helper");
    const [pid] = stub.starts();
    process.kill(pid!, "SIGKILL");
    expect(await pending).toBe("helper-crashed");
    expect(h.loadedModel).toBeNull();
    await waitFor(() => !pidAlive(pid!), "the killed process to be gone");

    stub.ctl({ transcribe: "ok" });
    await h.warm(MODEL);
    const r = await h.transcribe(tx("k2", pcmOf(3, 8)));
    expect(r.text).toBe(`pcm:8:${sha1(pcmOf(3, 8)).slice(0, 8)}`);
    const pids = stub.starts();
    expect(pids).toHaveLength(2);
    expect(pids[1]).not.toBe(pid);
    expect(stub.entries("req").filter((e) => e.cmd === "load")).toHaveLength(2);
  });

  test("an exit in the middle of a request fails that call, and the queued ones are run once more and fail with helper-crashed again", async () => {
    // Rule pinned before R-S13: every call that was in the dead process fails with helper-crashed when the helper keeps dying.
    // What R-S13 adds, pinned by the next describe block: a queued call that never ran gets one more try on a new process.
    const h = await loaded();
    stub.ctl({ transcribe: "exit" });
    const calls = [0, 1, 2].map((i) => codeOf(h.transcribe(tx(`x${i}`, pcmOf(1, 4)))));
    expect(await Promise.all(calls)).toEqual(["helper-crashed", "helper-crashed", "helper-crashed"]);
    stub.ctl({ transcribe: "ok" });
    await h.warm(MODEL);
    expect(await codeOf(h.transcribe(tx("after", pcmOf(1, 4))))).toBe("ok");
    // First process (x0 ran and died), second process (x1 ran and died, x2 had its one retry), third process for "after".
    expect(stub.starts()).toHaveLength(3);
    expect(stub.entries("req").filter((e) => e.cmd === "transcribe").map((e) => e.id).length).toBe(3);
  });

  test("an answer written just before the helper exits is delivered, not lost to the crash", async () => {
    const h = await loaded();
    stub.ctl({ transcribe: "exit-after-answer", text: "last words" });
    expect((await h.transcribe(tx("l", pcmOf(1, 4)))).text).toBe("last words");
    stub.ctl({ transcribe: "ok", text: "again" });
    await waitFor(() => !pidAlive(stub.starts()[0]!), "the first helper to be gone");
    await h.warm(MODEL);
    expect((await h.transcribe(tx("l2", pcmOf(1, 4)))).text).toBe("again");
    expect(stub.starts()).toHaveLength(2);
  });

  test("a binary that exits at once is helper-crashed on every call, never an unhandled error", async () => {
    const dir = path.join(ROOT, "gone");
    mkdirSync(dir, { recursive: true });
    const bin = path.join(dir, "agetor-dictation");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n");
    chmodSync(bin, 0o755);
    writeFileSync(path.join(dir, "silero-vad.bin"), "x");
    const h = make({ binPath: bin });
    expect(await codeOf(h.detect(pcmOf(1, 20)))).toBe("helper-crashed");
    expect(await codeOf(h.detect(pcmOf(1, 20)))).toBe("helper-crashed");
  });
});

describe("cancel", () => {
  test("a cancel reaches the helper, the call rejects `cancelled`, and the same process answers the next request", async () => {
    const h = await loaded();
    stub.ctl({ transcribe: "wait-cancel" });
    const p = codeOf(h.transcribe(tx("c1", pcmOf(1, 4))));
    await waitFor(() => stub.entries("req").some((e) => e.cmd === "transcribe"), "the transcribe to start");
    h.cancel("c1");
    expect(await p).toBe("cancelled");
    expect(stub.entries("cancel")).toHaveLength(1);
    stub.ctl({ transcribe: "ok" });
    expect(await codeOf(h.transcribe(tx("c2", pcmOf(1, 4))))).toBe("ok");
    // Same process, and the model was not reloaded.
    expect(stub.starts()).toHaveLength(1);
    expect(stub.entries("req").filter((e) => e.cmd === "load")).toHaveLength(1);
  });

  test("a cancel for a frame still waiting in the write queue never sends it", async () => {
    const h = await loaded();
    const first = pcmOf(3, 5_000_000);
    const second = pcmOf(4, 5_000_000);
    const p1 = codeOf(h.transcribe(tx("q1", first)));
    const p2 = codeOf(h.transcribe(tx("q2", second)));
    h.cancel("q2");
    expect(await p2).toBe("cancelled");
    expect(await p1).toBe("ok");
    const sent = stub.entries("req").filter((e) => e.cmd === "transcribe");
    expect(sent.map((e) => e.pcmSha1)).toEqual([sha1(first)]);
    expect(stub.entries("cancel")).toHaveLength(0);
  });

  test("a cancel that arrives before its transcribe refuses it, once, and expires after 30 s", async () => {
    let clock = 1_000_000;
    const h = await loaded({ now: () => clock });
    h.cancel("early");
    expect(await codeOf(h.transcribe(tx("early", pcmOf(1, 4))))).toBe("cancelled");
    expect(stub.entries("req").filter((e) => e.cmd === "transcribe")).toHaveLength(0);
    // The tombstone was consumed: the same id is usable again.
    expect(await codeOf(h.transcribe(tx("early", pcmOf(1, 4))))).toBe("ok");

    h.cancel("stale");
    clock += 31_000;
    expect(await codeOf(h.transcribe(tx("stale", pcmOf(1, 4))))).toBe("ok");
  });

  test("a second transcribe with an id that is still running is a bad-request", async () => {
    const h = await loaded();
    stub.ctl({ transcribe: "wait-cancel" });
    const first = codeOf(h.transcribe(tx("dup", pcmOf(1, 4))));
    await waitFor(() => stub.entries("req").some((e) => e.cmd === "transcribe"), "the first transcribe to start");
    expect(await codeOf(h.transcribe(tx("dup", pcmOf(1, 4))))).toBe("bad-request");
    h.cancel("dup");
    expect(await first).toBe("cancelled");
  });

  test("cancelling an id nobody knows, many times, is harmless", async () => {
    const h = await loaded();
    for (let i = 0; i < 100; i++) h.cancel(`ghost-${i}`);
    expect(await codeOf(h.transcribe(tx("fresh", pcmOf(1, 4))))).toBe("ok");
  });
});

describe("timeouts", () => {
  test("a transcribe that never answers is `timeout`, the other pending call is helper-crashed, and the process is killed", async () => {
    timeouts.transcribeBase = 150;
    timeouts.detect = 150;
    const h = await loaded();
    stub.ctl({ transcribe: "hang" });
    const hung = codeOf(h.transcribe(tx("h1", pcmOf(1, 8))));
    // A load, not a detect, a transcribe or a verify: those queued behind the hung one are run again on the new process (R-S13 and R2-N5, see
    // below, where a verify behind a timed-out request is pinned). This used to be a verify.
    const queued = codeOf(h.warm(MODEL_2));
    expect(await hung).toBe("timeout");
    expect(await queued).toBe("helper-crashed");
    const [pid] = stub.starts();
    await waitFor(() => !pidAlive(pid!), "the hung helper to be killed");
    // And the client recovers.
    stub.ctl({ transcribe: "ok" });
    await h.warm(MODEL);
    expect(await codeOf(h.transcribe(tx("h2", pcmOf(1, 8))))).toBe("ok");
  });

  test("a hung load and a hung verify are `timeout`", async () => {
    timeouts.load = 150;
    timeouts.verify = 150;
    const h = make();
    stub.ctl({ load: "hang", verify: "hang" });
    expect(await codeOf(h.warm(MODEL))).toBe("timeout");
    expect(h.loadedModel).toBeNull();
    expect(await codeOf(h.verify(MODEL))).toBe("timeout");
  });

  test("a hung detect is `timeout` after its own limit", async () => {
    timeouts.detect = 150;
    const h = await loaded();
    stub.ctl({ detect: "hang" });
    const t0 = Date.now();
    expect(await codeOf(h.detect(pcmOf(1, 20)))).toBe("timeout");
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  test("the transcribe limit grows by one second per second of audio", async () => {
    timeouts.transcribeBase = 100;
    const h = await loaded();
    stub.ctl({ transcribe: "hang" });
    // 2 s of 16 kHz mono 16-bit audio is 64 000 bytes: the limit is 100 ms + 2 s.
    const t0 = Date.now();
    expect(await codeOf(h.transcribe(tx("long", pcmOf(1, 64_000))))).toBe("timeout");
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(1900);
    expect(took).toBeLessThan(4500);
    // The same hang with almost no audio ends a full second sooner than the long one's floor. The first timeout killed the helper.
    await h.warm(MODEL);
    const t1 = Date.now();
    expect(await codeOf(h.transcribe(tx("short", pcmOf(1, 100))))).toBe("timeout");
    expect(Date.now() - t1).toBeLessThan(1900);
  });

  test("a request's limit runs only while it is the oldest unanswered one: time queued behind a slow load is not its own", async () => {
    timeouts.detect = 250;
    const h = make();
    stub.ctl({ loadMs: 600 });
    const warm = h.warm(MODEL);
    // Queued behind the 600 ms load, longer than its own 250 ms limit, but it only starts counting when the load is answered.
    const detect = h.detect(pcmOf(1, 20));
    await warm;
    expect(await detect).toBe("pt");
  });
});

describe("unload, close and the idle window", () => {
  test("close fails what is pending with `cancelled`, closes stdin (the helper sees EOF) and leaves no process", async () => {
    const h = make();
    await h.warm(MODEL);
    stub.ctl({ transcribe: "wait-cancel" });
    const pending = codeOf(h.transcribe(tx("p", pcmOf(1, 4))));
    await waitFor(() => stub.entries("req").some((e) => e.cmd === "transcribe"), "the transcribe to start");
    await h.close();
    expect(await pending).toBe("cancelled");
    expect(stub.entries("eof")).toHaveLength(1);
    expect(pidAlive(stub.starts()[0]!)).toBe(false);
    expect(h.loadedModel).toBeNull();
  });

  test("an instance is reusable after close or unload, and both are harmless on a helper that never started", async () => {
    const idle = make();
    await idle.close();
    await idle.unload();
    expect(stub.starts()).toHaveLength(0);
    const h = make();
    await h.warm(MODEL);
    expect(await h.detect(pcmOf(1, 20))).toBe("pt");
    await h.close();
    await h.warm(MODEL);
    expect(await h.detect(pcmOf(1, 20))).toBe("pt");
    await h.unload();
    await h.warm(MODEL);
    expect(await h.detect(pcmOf(1, 20))).toBe("pt");
    expect(stub.starts()).toHaveLength(3);
  });

  test("a helper that ignores EOF is SIGKILLed after the five second grace", async () => {
    expect(DICTATION_HELPER_EXIT_GRACE_MS).toBe(5000);
    const h = make();
    stub.ctl({ ignoreEof: true });
    await h.warm(MODEL);
    const pid = stub.starts()[0]!;
    const t0 = Date.now();
    await h.close();
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(4800);
    expect(took).toBeLessThan(8000);
    expect(pidAlive(pid)).toBe(false);
  }, 15_000);

  test("five idle minutes (here 400 ms) close stdin and unload the model; a warm in between resets the window", async () => {
    const h = make({ idleUnloadMs: 400 });
    await h.warm(MODEL);
    const pid = stub.starts()[0]!;
    await sleep(250);
    expect(pidAlive(pid)).toBe(true);
    await h.warm(MODEL);
    await sleep(250);
    expect(pidAlive(pid)).toBe(true);
    await waitFor(() => !pidAlive(pid), "the idle unload");
    expect(stub.entries("eof")).toHaveLength(1);
    expect(h.loadedModel).toBeNull();
  });

  test("the idle timer cannot fire while a call is in flight", async () => {
    const h = await loaded({ idleUnloadMs: 150 });
    stub.ctl({ transcribe: "slow", ms: 450 });
    const r = await h.transcribe(tx("slow", pcmOf(5, 4)));
    expect(r.text).toBe(`pcm:4:${sha1(pcmOf(5, 4)).slice(0, 8)}`);
    expect(stub.entries("eof")).toHaveLength(0);
  });
});

describe("a failed inference ends the helper, so the next call starts a fresh one (R-M4)", () => {
  // The real helper answers `internal` to a failed detect or transcribe and then exits (main.cpp `fail_and_exit`): ggml's Metal
  // backend keeps a sticky error flag, so the process is never reused. Between that answer and the EOF the client still holds the old
  // session, so it must not say the model is loaded or send the next request there. The stub exits `internalExitMs` after the answer
  // (20 ms by default); a window of 600 ms makes the gap wide enough for a client that waits for the EOF to be caught in it.
  test.each(["transcribe", "detect"] as const)("an `internal` answer to a %s retires the session at once: nothing is loaded, and the next warm reloads in a new process", async (kind) => {
    const h = make();
    await h.warm(MODEL);
    const first = stub.starts()[0]!;
    stub.ctl(kind === "transcribe" ? { transcribe: "error", errorCode: "internal", internalExitMs: 600 } : { detect: "error", internalExitMs: 600 });
    const failed = kind === "transcribe" ? h.transcribe(tx("m4", pcmOf(1, 8))) : h.detect(pcmOf(1, 20));
    expect(await codeOf(failed)).toBe("internal");
    // The stub would stay up for 600 ms, but the client no longer trusts it: nothing is loaded, as far as a caller can see.
    expect(h.loadedModel).toBeNull();
    stub.ctl({ transcribe: "ok", detect: "ok", internalExitMs: undefined });
    await h.warm(MODEL);
    expect(stub.starts()).toHaveLength(2);
    expect(stub.entries("req").filter((e) => e.cmd === "load")).toHaveLength(2);
    expect(h.loadedModel).toEqual(MODEL);
    expect((await h.transcribe(tx("m4b", pcmOf(2, 8)))).text).toBe(`pcm:8:${sha1(pcmOf(2, 8)).slice(0, 8)}`);
    // The dying process is not left behind.
    await waitFor(() => !pidAlive(first), "the failed helper to be gone");
  });

  /** Talks to the stub directly, with its stdin held open, so only the stub itself can be what ends the process. */
  async function rawStub(kind: "detect" | "transcribe"): Promise<{ lines: string[]; code: number | null; exitedBy: "self" | "still-running" }> {
    const proc = Bun.spawn([stub.bin, "--vad", stub.vad], { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { ...process.env, ...stub.env } });
    const lines: string[] = [];
    let buf = "";
    void (async () => {
      for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
        buf += new TextDecoder().decode(chunk);
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          lines.push(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
        }
      }
    })();
    await proc.stdin.write(JSON.stringify({ id: 1, cmd: "load", path: MODEL.path, bytes: MODEL.bytes, sha256: MODEL.sha256 }) + "\n");
    await waitFor(() => lines.length === 1, "the load answer");
    await proc.stdin.write(JSON.stringify({ id: 2, cmd: kind, bytes: 4, language: "en", words: [] }) + "\n");
    await proc.stdin.write(new Uint8Array(4));
    await proc.stdin.flush();
    await waitFor(() => lines.length === 2, "the answer to the inference request");
    const raced = await Promise.race([proc.exited.then(() => "self" as const), sleep(1500).then(() => "still-running" as const)]);
    const code = proc.exitCode;
    proc.kill("SIGKILL");
    return { lines, code, exitedBy: raced };
  }

  test.each(["detect", "transcribe"] as const)("the stub exits with status 1 right after an internal answer to a %s, as the real helper does", async (kind) => {
    stub.ctl(kind === "detect" ? { detect: "error" } : { transcribe: "error", errorCode: "internal" });
    const r = await rawStub(kind);
    expect(JSON.parse(r.lines[1]!)).toEqual({ id: 2, error: "internal" });
    expect(r.exitedBy).toBe("self");
    expect(r.code).toBe(1);
  });

  test("any other error leaves the stub running (only a failed inference ends the real helper)", async () => {
    stub.ctl({ transcribe: "error", errorCode: "busy" });
    const r = await rawStub("transcribe");
    expect(JSON.parse(r.lines[1]!)).toEqual({ id: 2, error: "busy" });
    expect(r.exitedBy).toBe("still-running");
  });

  test("after the exit, the next call is served by a new process that has the model again", async () => {
    const h = make();
    await h.warm(MODEL);
    stub.ctl({ detect: "error" });
    expect(await codeOf(h.detect(pcmOf(1, 20)))).toBe("internal");
    stub.ctl({ detect: "ok" });
    await waitFor(() => !pidAlive(stub.starts()[0]!), "the first helper to exit");
    expect(h.loadedModel).toBeNull();
    await h.warm(MODEL);
    expect(await h.detect(pcmOf(1, 20))).toBe("pt");
    expect(stub.starts()).toHaveLength(2);
  });
});

describe("a load that fails inside the model code ends the helper too (R5-N8)", () => {
  // The real helper exits right after answering a load with `internal` or `model-mismatch` (main.cpp `answer_and_exit`). The stub does
  // not, so a process that is gone here is the client's doing: it retired the session at once instead of waiting for the EOF.
  test.each(["internal", "model-mismatch"] as const)("an `%s` answer to a load retires the session at once, keeps its own code, and the next warm starts a new process", async (code) => {
    const h = make();
    stub.ctl({ load: code });
    expect(await codeOf(h.warm(MODEL))).toBe(code);
    const first = stub.starts()[0]!;
    await waitFor(() => !pidAlive(first), "the helper to be retired by the client");
    expect(h.loadedModel).toBeNull();
    expect(h.heldModel).toBeNull();
    stub.ctl({ load: "ok" });
    expect(await codeOf(h.warm(MODEL))).toBe("ok");
    expect(stub.starts()).toHaveLength(2);
    // The failed load was not run a second time as a crash retry: one failing load, one good one.
    expect(stub.entries("req").filter((e) => e.cmd === "load")).toHaveLength(2);
  });

  test("a transcribe queued behind the failing load never ran: it is run once on the new process, which loads the model again", async () => {
    const h = make();
    stub.ctl({ load: "internal" });
    const failing = codeOf(h.warm(MODEL));
    const queued = h.transcribe(tx("behind-load", pcmOf(4, 8)));
    queued.catch(() => undefined);
    expect(await failing).toBe("internal");
    stub.ctl({ load: "ok" });
    expect((await queued).text).toBe(`pcm:8:${sha1(pcmOf(4, 8)).slice(0, 8)}`);
    expect(stub.starts()).toHaveLength(2);
    // The first process may have been handed the frame before it was retired (and answered it model-missing); only the second decoded it.
    const second = stub.entries("req").filter((e) => e.pid === stub.starts()[1]);
    expect(second.map((e) => e.cmd)).toEqual(["load", "transcribe"]);
  });
});

describe("a request queued behind one that timed out runs again on the new process (R-S13)", () => {
  test("a transcribe queued behind a timed-out early detect succeeds: the model is reloaded and the transcribe runs once", async () => {
    timeouts.detect = 150;
    const h = make();
    await h.warm(MODEL);
    stub.ctl({ detect: "hang" });
    const early = codeOf(h.detect(pcmOf(1, 20)));
    const queued = h.transcribe(tx("behind", pcmOf(2, 8)));
    expect(await early).toBe("timeout");
    expect((await queued).text).toBe(`pcm:8:${sha1(pcmOf(2, 8)).slice(0, 8)}`);
    expect(stub.starts()).toHaveLength(2);
    expect(stub.entries("req").filter((e) => e.cmd === "load")).toHaveLength(2);
    // It never ran on the process that hung, and it ran once on the new one.
    expect(stub.entries("req").filter((e) => e.cmd === "transcribe")).toHaveLength(1);
  });

  test("a detect queued behind a timed-out transcribe is retried the same way", async () => {
    timeouts.transcribeBase = 150;
    const h = make();
    await h.warm(MODEL);
    stub.ctl({ transcribe: "hang" });
    const hung = codeOf(h.transcribe(tx("hang", pcmOf(1, 8))));
    const queued = h.detect(pcmOf(1, 20));
    expect(await hung).toBe("timeout");
    expect(await queued).toBe("pt");
    expect(stub.starts()).toHaveLength(2);
  });

  test("a transcribe whose own process dies is not run a second time", async () => {
    const h = make();
    await h.warm(MODEL);
    stub.ctl({ transcribe: "exit" });
    expect(await codeOf(h.transcribe(tx("dies", pcmOf(1, 4))))).toBe("helper-crashed");
    expect(stub.entries("req").filter((e) => e.cmd === "transcribe")).toHaveLength(1);
    expect(stub.starts()).toHaveLength(1);
  });

  test("the retry is made once: a request that crashes the new process too fails with helper-crashed", async () => {
    timeouts.detect = 150;
    const h = make();
    await h.warm(MODEL);
    stub.ctl({ detect: "hang" });
    const early = codeOf(h.detect(pcmOf(1, 20)));
    stub.ctl({ transcribe: "exit" });
    const queued = codeOf(h.transcribe(tx("twice", pcmOf(2, 8))));
    expect(await early).toBe("timeout");
    expect(await queued).toBe("helper-crashed");
    expect(stub.entries("req").filter((e) => e.cmd === "transcribe")).toHaveLength(1);
    expect(stub.starts()).toHaveLength(2);
  });

  test("a close in the same tick the process was lost refuses the retry: no new process is started", async () => {
    timeouts.detect = 150;
    const h = await loaded();
    // Calls `unload` the moment a session is retired because its process was lost, the way a quitting app could.
    const probe = h as unknown as { retire(...args: unknown[]): void };
    const retire = probe.retire.bind(h);
    probe.retire = (...args: unknown[]) => {
      retire(...args);
      if (args[1] === "helper-crashed") void h.unload();
    };
    stub.ctl({ detect: "hang" });
    const early = codeOf(h.detect(pcmOf(1, 20)));
    const queued = codeOf(h.transcribe(tx("closing", pcmOf(2, 8))));
    expect(await early).toBe("timeout");
    expect(await queued).toBe("cancelled");
    await sleep(100);
    expect(stub.starts()).toHaveLength(1);
    expect(stub.entries("req").filter((e) => e.cmd === "transcribe")).toHaveLength(0);
  });

  test("a cancel that arrives while the retry reloads the model refuses the retry", async () => {
    timeouts.detect = 150;
    const h = make();
    await h.warm(MODEL);
    stub.ctl({ detect: "hang", loadMs: 700 });
    const early = codeOf(h.detect(pcmOf(1, 20)));
    const queued = codeOf(h.transcribe(tx("gone", pcmOf(2, 8))));
    expect(await early).toBe("timeout");
    h.cancel("gone");
    expect(await queued).toBe("cancelled");
    expect(stub.entries("req").filter((e) => e.cmd === "transcribe")).toHaveLength(0);
  });
});

describe("R2-S9 and R2-N5: the retry's edge cases", () => {
  test("a cancel during the retry's model reload ends the transcribe at once, not when the reload ends (R2-S9)", async () => {
    timeouts.detect = 150;
    const h = make();
    await h.warm(MODEL);
    stub.ctl({ detect: "hang", loadMs: 2500 });
    const early = codeOf(h.detect(pcmOf(1, 20)));
    const reloads: boolean[] = [];
    const queued = codeOf(h.transcribe({ ...tx("gone", pcmOf(2, 8)), onReload: (loading) => void reloads.push(loading) }));
    expect(await early).toBe("timeout");
    await waitFor(() => reloads.length > 0, "the retry to start its reload");
    expect(reloads).toEqual([true]);
    const t0 = Date.now();
    h.cancel("gone");
    expect(await queued).toBe("cancelled");
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(stub.entries("req").filter((e) => e.cmd === "transcribe")).toHaveLength(0);
    // A recording that comes right after does not have to wait for the reload either: it shares it.
    stub.ctl({ loadMs: 0 });
    expect((await h.transcribe(tx("next", pcmOf(3, 8)))).noSpeech).toBe(false);
    expect(stub.entries("req").filter((e) => e.cmd === "load")).toHaveLength(2);
  });

  test("onReload is told when the reload ends too, and a retry that is not cancelled still runs once", async () => {
    timeouts.detect = 150;
    const h = make();
    await h.warm(MODEL);
    stub.ctl({ detect: "hang", loadMs: 100 });
    const early = codeOf(h.detect(pcmOf(1, 20)));
    const reloads: boolean[] = [];
    const out = await h.transcribe({ ...tx("kept", pcmOf(2, 8)), onReload: (loading) => void reloads.push(loading) });
    expect(await early).toBe("timeout");
    expect(out.text).toBe(`pcm:8:${sha1(pcmOf(2, 8)).slice(0, 8)}`);
    expect(reloads).toEqual([true, false]);
    expect(stub.entries("req").filter((e) => e.cmd === "transcribe")).toHaveLength(1);
  });

  test("the retry loads the model the request was made for, not the newest one asked for in between (R2-N5)", async () => {
    timeouts.detect = 150;
    const h = make();
    await h.warm(MODEL);
    stub.ctl({ detect: "hang" });
    const early = codeOf(h.detect(pcmOf(1, 20)));
    const queued = h.transcribe(tx("own", pcmOf(2, 8)));
    // The setting changed after the transcribe was queued: a load of the other model is sent behind it, on the same process.
    const switched = codeOf(h.warm(MODEL_2));
    expect(await early).toBe("timeout");
    expect((await queued).text).toBe(`pcm:8:${sha1(pcmOf(2, 8)).slice(0, 8)}`);
    expect(await switched).toBe("helper-crashed");
    const secondProcess = stub.entries("req").filter((e) => e.pid === stub.starts()[1]);
    expect(secondProcess.filter((e) => e.cmd === "load").map((e) => e.path)).toEqual([MODEL.path]);
    expect(secondProcess.filter((e) => e.cmd === "transcribe")).toHaveLength(1);
  });

  test("a verify queued behind an `internal` answer is run again on the new process instead of failing with helper-crashed (R2-N5)", async () => {
    const h = await loaded();
    stub.ctl({ detect: "error" });
    const failing = codeOf(h.detect(pcmOf(1, 20)));
    const verifying = codeOf(h.verify(MODEL));
    expect(await failing).toBe("internal");
    expect(await verifying).toBe("ok");
    expect(stub.starts()).toHaveLength(2);
    const second = stub.entries("req").filter((e) => e.pid === stub.starts()[1]);
    expect(second.map((e) => e.cmd)).toEqual(["verify"]);
  });

  test("a verify queued behind a timed-out transcribe is run again on the new process too (R2-N5; it used to fail with helper-crashed)", async () => {
    timeouts.transcribeBase = 150;
    const h = await loaded();
    stub.ctl({ transcribe: "hang" });
    const hung = codeOf(h.transcribe(tx("h1", pcmOf(1, 8))));
    const queued = codeOf(h.verify(MODEL));
    expect(await hung).toBe("timeout");
    expect(await queued).toBe("ok");
    expect(stub.starts()).toHaveLength(2);
  });

  test("a verify that was itself running when the process died is not run a second time", async () => {
    const h = await loaded();
    stub.ctl({ verify: "hang" });
    timeouts.verify = 150;
    expect(await codeOf(h.verify(MODEL))).toBe("timeout");
    expect(stub.entries("req").filter((e) => e.cmd === "verify")).toHaveLength(1);
    expect(stub.starts()).toHaveLength(1);
  });
});

describe("R5-S3: `helper-missing` means only that the binary or the detector file is not there", () => {
  /** An executable beside a readable `silero-vad.bin` that the OS cannot start: its interpreter does not exist, so the spawn itself fails. */
  function unstartableBinary(name: string): string {
    const dir = path.join(ROOT, name);
    mkdirSync(dir, { recursive: true });
    const bin = path.join(dir, "agetor-dictation");
    writeFileSync(bin, "#!/nonexistent/interpreter\n");
    chmodSync(bin, 0o755);
    writeFileSync(path.join(dir, "silero-vad.bin"), "x");
    return bin;
  }

  test("a spawn that fails while both files are there is helper-crashed (retryable), for every call; the files going missing is still helper-missing", async () => {
    const bin = unstartableBinary("unstartable");
    const h = new DictationHelper({ binPath: bin, env: { ...process.env, ...stub.env } });
    helpers.push(h);
    // Positive control: the files resolve, so this is not the "no binary" case.
    expect(h.available()).toBe(true);
    expect(await codeOf(h.warm(MODEL))).toBe("helper-crashed");
    expect(await codeOf(h.verify(MODEL))).toBe("helper-crashed");
    expect(await codeOf(h.detect(pcmOf(1, 4)))).toBe("helper-crashed");
    expect(await codeOf(h.transcribe(tx("s", pcmOf(1, 4))))).toBe("helper-crashed");
    // The same instance recovers as soon as the binary can start.
    writeFileSync(bin, readFileSync(stub.bin));
    chmodSync(bin, 0o755);
    expect(await codeOf(h.warm(MODEL))).toBe("ok");
    // And with the files gone it is still the permanent answer.
    rmSync(path.dirname(bin), { recursive: true, force: true });
    await h.unload();
    expect(h.available()).toBe(false);
    expect(await codeOf(h.warm(MODEL))).toBe("helper-missing");
  });

  test("a `helper-missing` answer from a RUNNING helper (its speech detector would not start) is helper-crashed, for a transcribe, a load and a verify; the process stays usable", async () => {
    const h = await loaded();
    stub.ctl({ transcribe: "error", errorCode: "helper-missing" });
    expect(await codeOf(h.transcribe(tx("hm", pcmOf(1, 4))))).toBe("helper-crashed");
    stub.ctl({ transcribe: "ok", verify: "helper-missing" as unknown as "ok" });
    expect(await codeOf(h.verify(MODEL))).toBe("helper-crashed");
    stub.ctl({ verify: "ok", load: "helper-missing" as unknown as "ok" });
    expect(await codeOf(h.warm(MODEL_2))).toBe("helper-crashed");
    stub.ctl({ load: "ok" });
    expect(await codeOf(h.warm(MODEL))).toBe("ok");
    expect(await codeOf(h.transcribe(tx("hm2", pcmOf(1, 4))))).toBe("ok");
    // One process the whole time: a failed answer from a live helper never costs a respawn.
    expect(stub.starts()).toHaveLength(1);
  });
});

describe("R5-S5: once cancel(id) returns, that id never starts again", () => {
  test("cancelled while running behind another request, the process killed before it answers the cancel: `cancelled`, not retried, no new process", async () => {
    const h = await loaded();
    // The detect never answers, so the transcribe is the request behind it; not serial, so the stub has the transcribe in hand at once.
    stub.ctl({ detect: "hang", transcribe: "wait-cancel", serial: false });
    const hungDetect = codeOf(h.detect(pcmOf(1, 20)));
    await waitFor(() => stub.entries("req").some((e) => e.cmd === "detect"), "the detect to reach the helper");
    const target = codeOf(h.transcribe(tx("gone", pcmOf(2, 8))));
    await waitFor(() => stub.entries("req").some((e) => e.cmd === "transcribe"), "the transcribe to reach the helper");
    const [pid] = stub.starts();
    // Freeze the helper so it cannot answer the cancel, cancel, then kill it.
    process.kill(pid!, "SIGSTOP");
    h.cancel("gone");
    // A retry on the next process would be answered at once, so a retry shows up as `ok` here instead of hanging the test.
    stub.ctl({ detect: "ok", transcribe: "ok", serial: undefined });
    process.kill(pid!, "SIGKILL");
    expect(await target).toBe("cancelled");
    expect(await hungDetect).toBe("helper-crashed");
    await waitFor(() => !pidAlive(pid!), "the killed process to be gone");
    // Positive control for the absence checks: another call really does start a second process now.
    expect(await codeOf(h.warm(MODEL))).toBe("ok");
    expect(stub.starts()).toHaveLength(2);
    // The cancelled id never reached any process a second time.
    const transcribes = stub.entries("req").filter((e) => e.cmd === "transcribe");
    expect(transcribes).toHaveLength(1);
    expect(transcribes[0]!.pid).toBe(pid as number);
  });

  test("a request queued behind the cancelled one still gets its one retry on the new process", async () => {
    const h = await loaded();
    stub.ctl({ detect: "hang", transcribe: "wait-cancel", serial: false });
    const hungDetect = codeOf(h.detect(pcmOf(1, 20)));
    await waitFor(() => stub.entries("req").some((e) => e.cmd === "detect"), "the detect to reach the helper");
    const target = codeOf(h.transcribe(tx("gone", pcmOf(2, 8))));
    await waitFor(() => stub.entries("req").some((e) => e.cmd === "transcribe"), "the transcribe to reach the helper");
    const behind = h.transcribe(tx("behind", pcmOf(3, 8)));
    behind.catch(() => undefined); // an assertion above failing must not leave this as an unhandled rejection
    const [pid] = stub.starts();
    process.kill(pid!, "SIGSTOP");
    h.cancel("gone");
    stub.ctl({ transcribe: "ok", detect: "ok", serial: undefined });
    process.kill(pid!, "SIGKILL");
    expect(await target).toBe("cancelled");
    expect((await behind).text).toBe(`pcm:8:${sha1(pcmOf(3, 8)).slice(0, 8)}`);
    expect(await hungDetect).toBe("helper-crashed");
    const ids = stub.entries("req").filter((e) => e.cmd === "transcribe" && e.pid !== pid);
    expect(ids.map((e) => e.pcmSha1)).toEqual([sha1(pcmOf(3, 8))]);
  });

  test("a cancelled request at the head of the queue that the helper never answers ends `cancelled` at its limit, not `timeout`", async () => {
    timeouts.transcribeBase = 200;
    const h = await loaded();
    stub.ctl({ transcribe: "hang" });
    const hung = codeOf(h.transcribe(tx("hung", pcmOf(1, 8))));
    await waitFor(() => stub.entries("req").some((e) => e.cmd === "transcribe"), "the transcribe to reach the helper");
    h.cancel("hung");
    expect(await hung).toBe("cancelled");
    // A request that is not cancelled still times out as before (the mapping is only for a request the caller already gave up on).
    const h2 = await loaded();
    const plain = codeOf(h2.transcribe(tx("plain", pcmOf(1, 8))));
    expect(await plain).toBe("timeout");
  });
});

describe("the idle-unload guards each have a test that fails without them (R-S21)", () => {
  type IdleProbe = { onIdle(): void };
  const probe = (h: DictationHelper) => h as unknown as IdleProbe;

  test("a timer that fires before the injected clock says the helper has been idle long enough re-arms instead of unloading", async () => {
    // Pins the `idleFor < idleUnloadMs` branch of onIdle: without it the first timer unloads the model at 200 ms.
    let clock = 1_000_000;
    const h = make({ idleUnloadMs: 200, now: () => clock });
    await h.warm(MODEL);
    const pid = stub.starts()[0]!;
    await sleep(520); // two timer periods, the clock has not moved
    expect(pidAlive(pid)).toBe(true);
    expect(stub.entries("eof")).toHaveLength(0);
    clock += 200;
    await waitFor(() => !pidAlive(pid), "the re-armed timer to unload once the clock says idle");
    expect(stub.entries("eof")).toHaveLength(1);
  });

  test("onIdle never unloads while a call is in flight, whatever the clock says", async () => {
    // Pins the `activeCalls > 0` guard: the call bracket clears the timer, so only a direct call reaches it.
    let clock = 1_000_000;
    const h = make({ idleUnloadMs: 60_000, now: () => clock });
    await h.warm(MODEL);
    stub.ctl({ transcribe: "slow", ms: 400 });
    const call = h.transcribe(tx("inflight", pcmOf(5, 4)));
    await waitFor(() => stub.entries("req").some((e) => e.cmd === "transcribe"), "the transcribe to reach the helper");
    clock += 1_000_000;
    probe(h).onIdle();
    expect((await call).text).toBe(`pcm:4:${sha1(pcmOf(5, 4)).slice(0, 8)}`);
    expect(stub.entries("eof")).toHaveLength(0);
  });

  test("onIdle with no process is a no-op", async () => {
    // Pins the `!this.session` guard: without it the retire of a null session throws inside a timer callback.
    const h = make({ idleUnloadMs: 60_000 });
    expect(() => probe(h).onIdle()).not.toThrow();
    await h.warm(MODEL);
    await h.close();
    expect(() => probe(h).onIdle()).not.toThrow();
    expect(stub.entries("eof")).toHaveLength(1);
  });

  test("a call that ends re-arms the timer from the end of the call, not from its start", async () => {
    const h = make({ idleUnloadMs: 400 });
    await h.warm(MODEL);
    const pid = stub.starts()[0]!;
    stub.ctl({ transcribe: "slow", ms: 500 });
    await h.transcribe(tx("long", pcmOf(1, 4)));
    await sleep(250); // 750 ms after the call began, 250 ms after it ended: not idle yet
    expect(pidAlive(pid)).toBe(true);
    await waitFor(() => !pidAlive(pid), "the idle unload after the call");
  });
});

describe("the stub obeys the rules of the real helper (R-S21)", () => {
  // Each rule is read from native/dictation/main.cpp: `do_detect` and `do_transcribe` answer model-missing while `g_ctx` is null
  // (and `do_load` frees the earlier model first, so a failed load leaves none); `kMaxQueue` is 4 waiting requests behind the running
  // one and `enqueue` answers `busy` past it; `handle_cancel` answers a queued request `cancelled` at once and reports found.
  test("a detect or transcribe with no model loaded is model-missing; a verify loads nothing", async () => {
    const h = make();
    expect(await codeOf(h.detect(pcmOf(1, 20)))).toBe("model-missing");
    expect(await codeOf(h.transcribe(tx("none", pcmOf(1, 4))))).toBe("model-missing");
    await h.verify(MODEL);
    expect(await codeOf(h.transcribe(tx("verified", pcmOf(1, 4))))).toBe("model-missing");
    await h.warm(MODEL);
    expect(await codeOf(h.transcribe(tx("loaded", pcmOf(1, 4))))).toBe("ok");
  });

  test("a failed load leaves nothing loaded, and so does a load that replaces a model and fails", async () => {
    const h = make();
    await h.warm(MODEL);
    stub.ctl({ load: "internal" });
    expect(await codeOf(h.warm(MODEL_2))).toBe("internal");
    stub.ctl({ load: "ok" });
    expect(await codeOf(h.transcribe(tx("after-failed-load", pcmOf(1, 4))))).toBe("model-missing");
    expect(h.loadedModel).toBeNull();
  });

  test("one request running and four waiting is the most the stub holds: the next answers busy, and each waiting one can be cancelled", async () => {
    const h = make();
    await h.warm(MODEL);
    stub.ctl({ transcribe: "wait-cancel" });
    const ids = Array.from({ length: 7 }, (_, i) => `q${i}`);
    const calls = ids.map((id) => codeOf(h.transcribe(tx(id, pcmOf(1, 4)))));
    // The sixth and seventh are over the limit: one running, four waiting.
    expect(await Promise.all([calls[5]!, calls[6]!])).toEqual(["busy", "busy"]);
    expect(stub.entries("req").filter((e) => e.cmd === "transcribe")).toHaveLength(1);
    // Newest first, so a waiting request is cancelled before it can start (as the real helper's queue erase does).
    for (const id of ids.slice(0, 5).reverse()) h.cancel(id);
    expect(await Promise.all(calls.slice(0, 5))).toEqual(["cancelled", "cancelled", "cancelled", "cancelled", "cancelled"]);
    // A waiting request that was cancelled never ran.
    expect(stub.entries("req").filter((e) => e.cmd === "transcribe")).toHaveLength(1);
  });
});

describe("finding the binary", () => {
  test("no binary: available() is false and every call is helper-missing", async () => {
    const none = new DictationHelper({ binPath: null });
    expect(none.available()).toBe(false);
    expect(await codeOf(none.warm(MODEL))).toBe("helper-missing");
    expect(await codeOf(none.verify(MODEL))).toBe("helper-missing");
    expect(await codeOf(none.detect(pcmOf(1, 4)))).toBe("helper-missing");
    expect(await codeOf(none.transcribe(tx("a", pcmOf(1, 4))))).toBe("helper-missing");
    await none.close();
    await none.unload();
  });

  test("the binary must be executable and its voice-activity file must exist", () => {
    expect(new DictationHelper({ binPath: stub.bin }).available()).toBe(true);
    expect(new DictationHelper({ binPath: stub.bin, vadPath: stub.vad }).available()).toBe(true);
    expect(new DictationHelper({ binPath: stub.bin, vadPath: path.join(ROOT, "no-such-vad.bin") }).available()).toBe(false);
    expect(new DictationHelper({ binPath: path.join(ROOT, "no-such-binary") }).available()).toBe(false);
    // A file that is not executable.
    expect(new DictationHelper({ binPath: stub.vad }).available()).toBe(false);
  });

  test("resolveDictationBinary: the seam is honored under NODE_ENV=test and under AGETOR_E2E_HARNESS_SEAMS=1, and only then", () => {
    const bundled = path.join(ROOT, "bundled");
    mkdirSync(bundled, { recursive: true });
    const bundledBin = path.join(bundled, "agetor-dictation");
    writeFileSync(bundledBin, "#!/bin/sh\n");
    chmodSync(bundledBin, 0o755);
    writeFileSync(path.join(bundled, "silero-vad.bin"), "x");

    expect(resolveDictationBinary({ NODE_ENV: "test", AGETOR_DICTATION_BIN: stub.bin }, "/nonexistent")).toEqual({ bin: stub.bin, vad: stub.vad });
    expect(resolveDictationBinary({ AGETOR_E2E_HARNESS_SEAMS: "1", AGETOR_DICTATION_BIN: stub.bin }, "/nonexistent")?.bin).toBe(stub.bin);
    // Outside a test or an e2e run the variable is just text: the bundled helper wins.
    expect(resolveDictationBinary({ AGETOR_DICTATION_BIN: stub.bin }, bundled)?.bin).toBe(bundledBin);
    expect(resolveDictationBinary({ AGETOR_DICTATION_BIN: stub.bin, AGETOR_E2E_HARNESS_SEAMS: "0" }, bundled)?.bin).toBe(bundledBin);
    // A seam that points nowhere is "missing": it never falls through to another binary.
    expect(resolveDictationBinary({ NODE_ENV: "test", AGETOR_DICTATION_BIN: "/nonexistent/bin" }, bundled)).toBeNull();
  });

  test("resolveDictationBinary never auto-discovers under NODE_ENV=test, and finds the bundled one otherwise", () => {
    const bundled = path.join(ROOT, "bundled");
    expect(resolveDictationBinary({ NODE_ENV: "test" }, bundled)).toBeNull();
    expect(resolveDictationBinary({ NODE_ENV: "test" })).toBeNull();
    expect(resolveDictationBinary({}, bundled)?.bin).toBe(path.join(bundled, "agetor-dictation"));
    // Nothing bundled and no vendor build of this checkout: null, or the dev checkout's own vendor build, never anything else.
    const dev = resolveDictationBinary({}, "/nonexistent");
    if (dev) expect(dev.bin.endsWith(path.join("vendor", "dictation", "agetor-dictation"))).toBe(true);
  });

  test("the env option decides both the seam and what the child sees", async () => {
    const h = new DictationHelper({ env: { NODE_ENV: "test", AGETOR_DICTATION_BIN: stub.bin, PATH: process.env.PATH, ...stub.env } });
    helpers.push(h);
    expect(h.available()).toBe(true);
    await h.warm(MODEL);
    expect(await h.detect(pcmOf(1, 20))).toBe("pt");
    const gone = new DictationHelper({ env: { NODE_ENV: "test", PATH: process.env.PATH } });
    expect(gone.available()).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------------ the real helper

// The same client contract against the real binary (vendor/dictation/agetor-dictation, or AGETOR_DICTATION_TEST_HELPER). It needs a
// ggml Whisper file (AGETOR_DICTATION_TEST_MODEL, the same variable scripts/build-dictation.test.ts reads) and macOS `say` and
// `afconvert` to make speech. Without them these tests are skipped and the skip is printed, never silent.
const REPO = path.resolve(import.meta.dir, "..", "..", "..");
const REAL_BIN = process.env.AGETOR_DICTATION_TEST_HELPER?.trim() || path.join(REPO, "vendor", "dictation", "agetor-dictation");
const REAL_VAD = [path.join(path.dirname(REAL_BIN), "silero-vad.bin"), path.join(REPO, "vendor", "dictation", "silero-vad.bin")].find((f) => existsSync(f)) ?? null;
const REAL_MODEL = process.env.AGETOR_DICTATION_TEST_MODEL?.trim() || null;
const isArm64Mac = process.platform === "darwin" && process.arch === "arm64";
const hasSpeechTools = existsSync("/usr/bin/say") && existsSync("/usr/bin/afconvert");
const hasRealHelper = isArm64Mac && existsSync(REAL_BIN) && REAL_VAD !== null;
const hasRealModel = hasRealHelper && REAL_MODEL !== null && existsSync(REAL_MODEL);
const realReady = hasRealModel && hasSpeechTools;
if (!realReady) {
  const why = !isArm64Mac
    ? "this is not an arm64 Mac"
    : !hasRealHelper
      ? `no built helper at ${path.relative(REPO, REAL_BIN)} (run \`bun run vendor:dictation\`)`
      : !hasRealModel
        ? `AGETOR_DICTATION_TEST_MODEL ${REAL_MODEL ? `(${REAL_MODEL}) does not exist` : "is not set"}`
        : "/usr/bin/say or /usr/bin/afconvert is missing";
  console.warn(`SKIPPED LOUDLY (helper.test.ts, the real helper): ${why}, so the tests of the real binary (inference failure exits, stdin closed mid-load, short words kept by the speech detector) did not run.`);
}
const realTest = realReady ? test : test.skip;
// The failure seam is in a development helper only: after `bun run build` the helper in vendor/ is a release one without it, and
// the tests that inject a failure through it skip, loudly, instead of failing on a correct binary (R4-S4).
const hasFailureSeam = realReady && helperHasTestSeam(REAL_BIN);
if (realReady && !hasFailureSeam) {
  console.warn(`SKIPPED LOUDLY (helper.test.ts, the failure seam): ${path.relative(REPO, REAL_BIN)} has no ${HELPER_TEST_SEAM_NAME}, so it is a release build. The tests that inject a failure did not run; build a development helper (\`bun run vendor:dictation\` without AGETOR_RELEASE_BUILD) to run them.`);
}
const seamTest = hasFailureSeam ? test : test.skip;
const REAL_LONG = 180_000;

type Line = Record<string, unknown> & { id?: unknown };

class RealHelper {
  readonly lines: Line[] = [];
  stderr = "";
  exitCode: number | null = null;
  signalCode: string | null = null;
  private readonly proc: ReturnType<typeof Bun.spawn>;
  private buffer = "";
  readonly sandbox = mkdtempSync(path.join(ROOT, "real-home-"));

  constructor(extraEnv: Record<string, string> = {}) {
    const env: Record<string, string> = { PATH: "/usr/bin:/bin", HOME: this.sandbox, TMPDIR: this.sandbox, NODE_ENV: "test", AGETOR_DICTATION_TRACE: "1", ...extraEnv };
    this.proc = Bun.spawn([REAL_BIN, "--vad", REAL_VAD!], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env, cwd: this.sandbox }); // spawn-exempt(test): runs the built helper
    void this.pump(this.proc.stdout as ReadableStream<Uint8Array>, (t) => this.onStdout(t));
    void this.pump(this.proc.stderr as ReadableStream<Uint8Array>, (t) => (this.stderr += t));
    void this.proc.exited.then((code) => {
      this.exitCode = code;
      this.signalCode = this.proc.signalCode;
    });
    realProcs.add(this);
  }

  private async pump(stream: ReadableStream<Uint8Array>, on: (t: string) => void): Promise<void> {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) on(decoder.decode(chunk, { stream: true }));
    } catch {
      /* the process went away */
    }
  }

  private onStdout(text: string): void {
    this.buffer += text;
    let i: number;
    while ((i = this.buffer.indexOf("\n")) >= 0) {
      const raw = this.buffer.slice(0, i);
      this.buffer = this.buffer.slice(i + 1);
      this.lines.push(JSON.parse(raw) as Line);
    }
  }

  async send(request: Record<string, unknown>, pcm?: Int16Array): Promise<void> {
    const sink = this.proc.stdin as { write(d: string | Uint8Array): number; flush(): Promise<number> | number; end(): unknown };
    sink.write(JSON.stringify(request) + "\n");
    if (pcm) sink.write(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    await sink.flush();
  }

  async load(model: { file: string; bytes: number; sha256: string }, id = "load"): Promise<Line> {
    await this.send({ id, cmd: "load", path: model.file, bytes: model.bytes, sha256: model.sha256 });
    return this.answer(id, 120_000);
  }

  audio(cmd: "detect" | "transcribe", id: string, pcm: Int16Array, extra: Record<string, unknown> = {}): Promise<void> {
    return this.send({ id, cmd, bytes: pcm.byteLength, ...extra }, pcm);
  }

  async answer(id: string, ms = 120_000): Promise<Line> {
    const t0 = Date.now();
    for (;;) {
      const hit = this.lines.find((l) => l.id === id);
      if (hit) return hit;
      if (this.exitCode !== null) {
        await sleep(30); // the last line is read before the exit code is delivered
        const late = this.lines.find((l) => l.id === id);
        if (late) return late;
        throw new Error(`the helper exited (${this.exitCode}/${this.signalCode}) before answering ${id}; stderr=${JSON.stringify(this.stderr)}`);
      }
      if (Date.now() - t0 > ms) throw new Error(`no answer for ${id} within ${ms} ms; stderr=${JSON.stringify(this.stderr)}`);
      await sleep(10);
    }
  }

  async waitStderr(pattern: RegExp, ms = 120_000): Promise<void> {
    const t0 = Date.now();
    while (!pattern.test(this.stderr)) {
      if (this.exitCode !== null) throw new Error(`the helper exited (${this.exitCode}) before stderr matched ${pattern}: ${JSON.stringify(this.stderr)}`);
      if (Date.now() - t0 > ms) throw new Error(`stderr never matched ${pattern}: ${JSON.stringify(this.stderr)}`);
      await sleep(10);
    }
  }

  /** The numbers the helper traced since `since` (a stderr offset): `agetor-dictation: trace <name> <n>`. */
  traced(name: string, since = 0): number[] {
    const out: number[] = [];
    for (const m of this.stderr.slice(since).matchAll(new RegExp(`trace ${name} (-?\\d+)\\n`, "g"))) out.push(Number(m[1]));
    return out;
  }

  endInput(): void {
    void (this.proc.stdin as { end(): unknown }).end();
  }

  async exit(ms = 15_000): Promise<number | null> {
    const raced = await Promise.race([this.proc.exited.then(() => "done" as const), sleep(ms).then(() => "late" as const)]);
    if (raced === "late") throw new Error(`the helper did not exit within ${ms} ms; stderr=${JSON.stringify(this.stderr)}`);
    await sleep(20);
    return this.exitCode;
  }

  kill(): void {
    this.proc.kill("SIGKILL");
  }
}

const realProcs = new Set<RealHelper>();
afterEach(() => {
  for (const h of realProcs) h.kill();
  realProcs.clear();
});

/** Speech from macOS `say`, as 16 kHz mono s16le, made once per run. */
const speechCache = new Map<string, Int16Array>();
function speak(text: string): Int16Array {
  const hit = speechCache.get(text);
  if (hit) return hit;
  const dir = mkdtempSync(path.join(ROOT, "say-"));
  const aiff = path.join(dir, "s.aiff");
  const wav = path.join(dir, "s.wav");
  const say = Bun.spawnSync(["/usr/bin/say", "-o", aiff, text], { stdout: "pipe", stderr: "pipe" }); // spawn-exempt(test): makes speech
  const conv = say.exitCode === 0 ? Bun.spawnSync(["/usr/bin/afconvert", "-f", "WAVE", "-d", "LEI16@16000", "-c", "1", aiff, wav], { stdout: "pipe", stderr: "pipe" }) : say; // spawn-exempt(test): converts it
  if (conv.exitCode !== 0) throw new Error(`could not make speech for ${JSON.stringify(text)}: ${conv.stderr.toString()}`);
  const b = readFileSync(wav);
  let off = 12;
  while (off + 8 <= b.length) {
    const id = b.toString("ascii", off, off + 4);
    const size = b.readUInt32LE(off + 4);
    if (id === "data") {
      const n = Math.min(size, b.length - off - 8) & ~1;
      const pcm = new Int16Array(b.buffer.slice(b.byteOffset + off + 8, b.byteOffset + off + 8 + n));
      speechCache.set(text, pcm);
      return pcm;
    }
    off += 8 + size + (size & 1);
  }
  throw new Error("the converted speech has no data chunk");
}
const silenceOf = (seconds: number) => new Int16Array(Math.round(seconds * 16000));
function join(...parts: Int16Array[]): Int16Array {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
}
/** `ms` of the voiced part of a clip, from the first loud sample: a word as short as the ones whisper's default speech gate drops. */
function voiced(clip: Int16Array, ms: number): Int16Array {
  let i = 0;
  while (i < clip.length && Math.abs(clip[i]!) < 600) i++;
  return clip.slice(i, i + Math.round(ms * 16));
}
function noiseOf(seconds: number): Int16Array {
  const out = new Int16Array(Math.round(seconds * 16000));
  let s = 0x2545f491;
  for (let i = 0; i < out.length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out[i] = ((s >>> 16) - 32768) / 3;
  }
  return out;
}

const SENTENCE = "The quick brown fox jumps over the lazy dog, and then it runs away across the wide green field.";
let realModel: { file: string; bytes: number; sha256: string } | null = null;
function model(): { file: string; bytes: number; sha256: string } {
  realModel ??= { file: REAL_MODEL!, bytes: statSync(REAL_MODEL!).size, sha256: createHash("sha256").update(readFileSync(REAL_MODEL!)).digest("hex") };
  return realModel;
}

describe("the real helper: a failed inference answers `internal` and exits, so the next request gets a clean helper (R-M4)", () => {
  realTest("with no failure injected the same requests succeed and the helper stays up (the control for the cases below)", async () => {
    const h = new RealHelper();
    expect(await h.load(model())).toEqual({ id: "load", ok: true });
    await h.audio("detect", "d", speak(SENTENCE));
    expect(await h.answer("d")).toMatchObject({ ok: true, language: "en" });
    await h.audio("transcribe", "t", speak(SENTENCE), { language: "auto", words: [] });
    const t = await h.answer("t");
    expect(t).toMatchObject({ ok: true, noSpeech: false, language: "en" });
    expect(String(t.text).length).toBeGreaterThan(10);
    await h.audio("transcribe", "t2", speak(SENTENCE), { language: "en", words: [] });
    expect(await h.answer("t2")).toMatchObject({ ok: true, noSpeech: false });
    expect(h.exitCode).toBeNull();
  }, REAL_LONG);

  const cases = [
    { site: "detect", cmd: "detect", extra: {} },
    { site: "language", cmd: "transcribe", extra: { language: "auto", words: [] } },
    { site: "decode", cmd: "transcribe", extra: { language: "en", words: [] } },
    { site: "decode-freed", cmd: "transcribe", extra: { language: "en", words: [] } },
    { site: "throw", cmd: "transcribe", extra: { language: "en", words: [] } },
    { site: "throw", cmd: "detect", extra: {} },
  ] as const;
  for (const c of cases) {
    seamTest(`${c.site} (${c.cmd}): the answer is internal, then the process exits with status 1 (not a signal), keeping nothing loaded for the next call`, async () => {
      const h = new RealHelper({ AGETOR_DICTATION_FAIL_INFERENCE: c.site });
      expect(await h.load(model())).toEqual({ id: "load", ok: true });
      await h.audio(c.cmd, "boom", speak(SENTENCE), c.extra);
      // A second request is already queued behind it: it is never answered by this process, so the client sees EOF.
      await h.audio("detect", "behind", speak(SENTENCE));
      expect(await h.answer("boom")).toEqual({ id: "boom", error: "internal" });
      expect(await h.exit()).toBe(1);
      expect(h.signalCode).toBeNull();
      expect(h.lines.filter((l) => l.id === "boom")).toHaveLength(1);
      expect(h.stderr).not.toMatch(/GGML_ASSERT|abort/i);
    }, REAL_LONG);
  }
});

describe("the real helper: a disk read error is `internal`, only different bytes are `model-mismatch` (R-S11)", () => {
  // The service deletes the file on `model-mismatch`, so a read that failed must never be reported as one.
  function fakeModelFile(): { file: string; bytes: number; sha256: string } {
    const bytes = 300_000;
    const data = new Uint8Array(bytes);
    for (let i = 0; i < bytes; i++) data[i] = (i * 31 + 7) & 255;
    const file = path.join(mkdtempSync(path.join(ROOT, "fake-model-")), "model.bin");
    writeFileSync(file, data);
    return { file, bytes, sha256: createHash("sha256").update(data).digest("hex") };
  }
  const realCheck = hasRealHelper && helperHasTestSeam(REAL_BIN) ? test : test.skip; // needs the failure seam, which a release helper lacks (R4-S4)

  realCheck("verify and load of a file whose reads fail answer internal; different bytes still answer model-mismatch", async () => {
    const m = fakeModelFile();
    const ok = new RealHelper();
    await ok.send({ id: "good", cmd: "verify", path: m.file, bytes: m.bytes, sha256: m.sha256 });
    expect(await ok.answer("good")).toEqual({ id: "good", ok: true });
    await ok.send({ id: "bad", cmd: "verify", path: m.file, bytes: m.bytes, sha256: "0".repeat(64) });
    expect(await ok.answer("bad")).toEqual({ id: "bad", error: "model-mismatch" });
    await ok.send({ id: "size", cmd: "verify", path: m.file, bytes: m.bytes + 1, sha256: m.sha256 });
    expect(await ok.answer("size")).toEqual({ id: "size", error: "model-mismatch" });

    // Every way the disk can fail while the helper looks at the model: opening it, asking about it, reading it.
    for (const site of ["open", "stat", "read"]) {
      const broken = new RealHelper({ AGETOR_DICTATION_FAIL_INFERENCE: site });
      await broken.send({ id: "v", cmd: "verify", path: m.file, bytes: m.bytes, sha256: m.sha256 });
      expect([site, await broken.answer("v")]).toEqual([site, { id: "v", error: "internal" }]);
      await broken.send({ id: "l", cmd: "load", path: m.file, bytes: m.bytes, sha256: m.sha256 });
      expect([site, await broken.answer("l")]).toEqual([site, { id: "l", error: "internal" }]);
      // A read error is not fatal to the helper: it keeps answering.
      await broken.send({ id: "again", cmd: "verify", path: m.file, bytes: m.bytes, sha256: m.sha256 });
      expect([site, await broken.answer("again")]).toEqual([site, { id: "again", error: "internal" }]);
      expect(broken.exitCode).toBeNull();
    }
    // A file that is not there, and a symlink, are still `model-missing`: they are verdicts, not disk errors.
    const gone = new RealHelper();
    await gone.send({ id: "gone", cmd: "verify", path: path.join(path.dirname(m.file), "absent.bin"), bytes: m.bytes, sha256: m.sha256 });
    expect(await gone.answer("gone")).toEqual({ id: "gone", error: "model-missing" });
    const link = path.join(path.dirname(m.file), "link.bin");
    symlinkSync(m.file, link);
    await gone.send({ id: "link", cmd: "verify", path: link, bytes: m.bytes, sha256: m.sha256 });
    expect(await gone.answer("link")).toEqual({ id: "link", error: "model-missing" });
  }, 60_000);
});

describe("the real helper: closing stdin while the model loads (R-S15)", () => {
  // Stopping a load part-way leaves whisper.cpp's Metal buffers half built; a normal `return` from main then runs ggml's static
  // destructors, which abort (SIGABRT, a macOS crash report). The helper leaves through `_exit(0)` instead. Where in the load the
  // stop lands depends on the machine, so the stdin is closed at several fractions of this machine's own measured load time.
  realTest("exits 0 after freeing, never with a signal, at every point of the load, and answers the load `cancelled` or ok", async () => {
    const timing = new RealHelper();
    expect(await timing.load(model())).toEqual({ id: "load", ok: true });
    const loadMs = Number(/trace load (\d+)ms/.exec(timing.stderr)?.[1] ?? 0);
    expect(loadMs).toBeGreaterThan(0);
    timing.endInput();
    expect(await timing.exit(30_000)).toBe(0);

    const fractions = [0.1, 0.25, 0.4, 0.55, 0.7, 0.85, 1.0];
    const outcomes: string[] = [];
    for (const fraction of fractions) {
      const h = new RealHelper();
      await h.send({ id: "ld", cmd: "load", path: model().file, bytes: model().bytes, sha256: model().sha256 });
      await h.waitStderr(/trace hash \d+ms/); // the first pass is done: whisper.cpp reads the weights from here
      await sleep(Math.round(loadMs * fraction));
      h.endInput();
      const code = await h.exit(30_000);
      outcomes.push(`${fraction}: ${code}/${h.signalCode}`);
      expect(h.signalCode).toBeNull();
      expect(code).toBe(0);
      expect(h.stderr).not.toMatch(/GGML_ASSERT|abort/i);
      const answer = h.lines.find((l) => l.id === "ld");
      if (answer) expect(answer.error === undefined || answer.error === "cancelled").toBe(true);
    }
    expect(outcomes).toHaveLength(fractions.length);
  }, 300_000);
});

describe("the real helper: short words between pauses reach the model (R-M5)", () => {
  /** "Set it to A", a pause, one short word, a pause, "B": returns the number of speech ranges the helper kept. */
  async function rangesFor(h: RealHelper, id: string, word: Int16Array | null): Promise<{ ranges: number; text: string }> {
    const parts = [speak("Set it to A"), silenceOf(1.0)];
    if (word) parts.push(word, silenceOf(1.0));
    parts.push(speak("B"));
    const since = h.stderr.length;
    await h.audio("transcribe", id, join(...parts), { language: "en", words: [] });
    const a = await h.answer(id);
    expect(a.ok).toBe(true);
    const [ranges] = h.traced("ranges", since);
    return { ranges: ranges ?? 0, text: String(a.text) };
  }

  realTest("a 200 ms word is kept as its own speech range, and the audio around it is unchanged", async () => {
    const h = new RealHelper();
    expect(await h.load(model())).toEqual({ id: "load", ok: true });
    const without = await rangesFor(h, "base", null);
    expect(without.ranges).toBe(2);
    const or = voiced(speak("or"), 200);
    expect(or.length).toBeGreaterThan(2500); // a real, voiced word of about 200 ms
    const withOr = await rangesFor(h, "with-or", or);
    expect(withOr.ranges).toBe(3);
    const shortTo = await rangesFor(h, "with-to", voiced(speak("to"), 150));
    expect(shortTo.ranges).toBe(3);
  }, REAL_LONG);

  realTest("silence is still no speech, and noise is still no text", async () => {
    const h = new RealHelper();
    expect(await h.load(model())).toEqual({ id: "load", ok: true });
    await h.audio("transcribe", "sil", silenceOf(5), { language: "auto", words: [] });
    expect(await h.answer("sil")).toEqual({ id: "sil", ok: true, text: "", language: null, noSpeech: true });
    await h.audio("transcribe", "noise", noiseOf(5), { language: "auto", words: [] });
    expect(await h.answer("noise")).toMatchObject({ ok: true, text: "", noSpeech: true });
    // A word shorter than the gate, alone, is below "is there speech at all": still nothing.
    await h.audio("transcribe", "tiny", join(silenceOf(1), voiced(speak("or"), 200), silenceOf(1)), { language: "auto", words: [] });
    expect(await h.answer("tiny")).toMatchObject({ ok: true, noSpeech: true });
    expect(h.traced("ranges")).toEqual([]);
  }, REAL_LONG);

  realTest("detect still counts only real speech: a clip of short words under 3 s answers null", async () => {
    const h = new RealHelper();
    expect(await h.load(model())).toEqual({ id: "load", ok: true });
    await h.audio("detect", "short", join(speak("Set it to A"), silenceOf(0.5), speak("B")));
    expect(await h.answer("short")).toEqual({ id: "short", ok: true, language: null });
  }, REAL_LONG);
});
