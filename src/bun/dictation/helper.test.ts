// The dictation helper client against a stub that speaks the real helper's wire protocol
// (docs/plans/agetor-whisper.md §4.3, TT2). The stub is `src/bun/fixtures/dictation/stub-helper.ts`: a separate
// process, so every crash here is a real one (`kill -9`, a mid-request exit, EOF, a hung process).
//
// `bun test` runs every file in one process: the shared timeout table and every env var this file changes are
// restored in afterAll.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { installDictationStub, pidAlive, type InstalledStub } from "../fixtures/dictation/stub-helper.ts";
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
    const h = make();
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
    const h = make();
    const pcm = new Uint8Array(3_000_003);
    for (let i = 0; i < pcm.length; i++) pcm[i] = (i * 7 + 3) & 255;
    await h.transcribe(tx("big", pcm, "pt", ["Agetor", "ação"]));
    const [entry] = stub.entries("req").filter((e) => e.cmd === "transcribe");
    expect(entry).toMatchObject({ bytes: 3_000_003, pcmSha1: sha1(pcm), language: "pt", words: ["Agetor", "ação"] });
  });

  test("the process is started with --vad pointing at the file beside the binary", async () => {
    const h = make();
    await h.detect(pcmOf(1, 20));
    expect(stub.entries("start")[0]!.argv).toEqual(["--vad", stub.vad]);
  });

  test("detect answers the language, or null when the helper heard too little", async () => {
    const h = make();
    expect(await h.detect(pcmOf(1, 20))).toBe("pt");
    stub.ctl({ detectLanguage: null });
    expect(await h.detect(pcmOf(1, 20))).toBeNull();
    stub.ctl({ detectLanguage: "de" });
    expect(await h.detect(pcmOf(1, 20))).toBe("de");
  });

  test("a failed detect throws; the spawn never carries the master API token", async () => {
    process.env.AGETOR_API_TOKEN = "master-token-must-not-leak";
    const h = make();
    stub.ctl({ detect: "error" });
    expect(await codeOf(h.detect(pcmOf(1, 20)))).toBe("internal");
    expect(stub.entries("start")[0]!.hasApiToken).toBe(false);
  });

  test("the helper's own answers: noSpeech and a null language pass through", async () => {
    const h = make();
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
    const h = make();
    stub.ctl({ transcribe: "error", errorCode: code });
    expect(await codeOf(h.transcribe(tx("e", pcmOf(1, 4))))).toBe(code);
  });

  test("an error string the client does not know becomes `internal`, and no message holds helper text, a path or stderr", async () => {
    const h = make();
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
    const h = make();
    stub.ctl({ garbage: true });
    expect(await h.detect(pcmOf(1, 20))).toBe("pt");
    const r = await h.transcribe(tx("g", pcmOf(7, 4)));
    expect(r.text).toBe(`pcm:4:${sha1(pcmOf(7, 4)).slice(0, 8)}`);
    expect(stub.starts()).toHaveLength(1);
  });

  test("an answer that does not have the transcribe shape is `internal`", async () => {
    const h = make();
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
    expect(await second).toBe("helper-crashed");
    expect(h.loadedModel).toBeNull();
    await waitFor(() => !pidAlive(stub.starts()[0]!), "the helper to be killed");
    stub.ctl({ transcribe: "ok", serial: undefined });
    expect((await h.transcribe(tx("again", pcmOf(2, 4)))).text).toBe(`pcm:4:${sha1(pcmOf(2, 4)).slice(0, 8)}`);
    expect(stub.starts()).toHaveLength(2);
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

  test("an exit in the middle of a request fails that call and every queued one with helper-crashed", async () => {
    const h = make();
    stub.ctl({ transcribe: "exit" });
    const calls = [0, 1, 2].map((i) => codeOf(h.transcribe(tx(`x${i}`, pcmOf(1, 4)))));
    expect(await Promise.all(calls)).toEqual(["helper-crashed", "helper-crashed", "helper-crashed"]);
    stub.ctl({ transcribe: "ok" });
    expect(await codeOf(h.transcribe(tx("after", pcmOf(1, 4))))).toBe("ok");
    expect(stub.starts()).toHaveLength(2);
  });

  test("an answer written just before the helper exits is delivered, not lost to the crash", async () => {
    const h = make();
    stub.ctl({ transcribe: "exit-after-answer", text: "last words" });
    expect((await h.transcribe(tx("l", pcmOf(1, 4)))).text).toBe("last words");
    stub.ctl({ transcribe: "ok", text: "again" });
    await waitFor(() => !pidAlive(stub.starts()[0]!), "the first helper to be gone");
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
    const h = make();
    await h.warm(MODEL);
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
    const h = make();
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
    const h = make({ now: () => clock });
    h.cancel("early");
    expect(await codeOf(h.transcribe(tx("early", pcmOf(1, 4))))).toBe("cancelled");
    expect(stub.entries("req")).toHaveLength(0);
    // The tombstone was consumed: the same id is usable again.
    expect(await codeOf(h.transcribe(tx("early", pcmOf(1, 4))))).toBe("ok");

    h.cancel("stale");
    clock += 31_000;
    expect(await codeOf(h.transcribe(tx("stale", pcmOf(1, 4))))).toBe("ok");
  });

  test("a second transcribe with an id that is still running is a bad-request", async () => {
    const h = make();
    stub.ctl({ transcribe: "wait-cancel" });
    const first = codeOf(h.transcribe(tx("dup", pcmOf(1, 4))));
    await waitFor(() => stub.entries("req").some((e) => e.cmd === "transcribe"), "the first transcribe to start");
    expect(await codeOf(h.transcribe(tx("dup", pcmOf(1, 4))))).toBe("bad-request");
    h.cancel("dup");
    expect(await first).toBe("cancelled");
  });

  test("cancelling an id nobody knows, many times, is harmless", async () => {
    const h = make();
    for (let i = 0; i < 100; i++) h.cancel(`ghost-${i}`);
    expect(await codeOf(h.transcribe(tx("fresh", pcmOf(1, 4))))).toBe("ok");
  });
});

describe("timeouts", () => {
  test("a transcribe that never answers is `timeout`, the other pending call is helper-crashed, and the process is killed", async () => {
    timeouts.transcribeBase = 150;
    timeouts.detect = 150;
    const h = make();
    stub.ctl({ transcribe: "hang" });
    const hung = codeOf(h.transcribe(tx("h1", pcmOf(1, 8))));
    const queued = codeOf(h.detect(pcmOf(1, 20)));
    expect(await hung).toBe("timeout");
    expect(await queued).toBe("helper-crashed");
    const [pid] = stub.starts();
    await waitFor(() => !pidAlive(pid!), "the hung helper to be killed");
    // And the client recovers.
    stub.ctl({ transcribe: "ok" });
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
    const h = make();
    stub.ctl({ detect: "hang" });
    const t0 = Date.now();
    expect(await codeOf(h.detect(pcmOf(1, 20)))).toBe("timeout");
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  test("the transcribe limit grows by one second per second of audio", async () => {
    timeouts.transcribeBase = 100;
    const h = make();
    stub.ctl({ transcribe: "hang" });
    // 2 s of 16 kHz mono 16-bit audio is 64 000 bytes: the limit is 100 ms + 2 s.
    const t0 = Date.now();
    expect(await codeOf(h.transcribe(tx("long", pcmOf(1, 64_000))))).toBe("timeout");
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(1900);
    expect(took).toBeLessThan(4500);
    // The same hang with almost no audio ends a full second sooner than the long one's floor.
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
    expect(await h.detect(pcmOf(1, 20))).toBe("pt");
    await h.close();
    expect(await h.detect(pcmOf(1, 20))).toBe("pt");
    await h.unload();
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
    const h = make({ idleUnloadMs: 150 });
    stub.ctl({ transcribe: "slow", ms: 450 });
    const r = await h.transcribe(tx("slow", pcmOf(5, 4)));
    expect(r.text).toBe(`pcm:4:${sha1(pcmOf(5, 4)).slice(0, 8)}`);
    expect(stub.entries("eof")).toHaveLength(0);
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
    expect(await h.detect(pcmOf(1, 20))).toBe("pt");
    const gone = new DictationHelper({ env: { NODE_ENV: "test", PATH: process.env.PATH } });
    expect(gone.available()).toBe(false);
  });
});
