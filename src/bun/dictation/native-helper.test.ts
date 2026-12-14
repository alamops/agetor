// The REAL helper binary (vendor/dictation/agetor-dictation, or AGETOR_DICTATION_TEST_HELPER) against the failures round 2 found in
// native/dictation/main.cpp (docs/plans/agetor-whisper-review-2.md R2-S8, R2-S15, R2-N5, R2-S12). It needs an arm64 Mac, a built
// helper, a ggml Whisper file (AGETOR_DICTATION_TEST_MODEL) and macOS `say` and `afconvert`. Without them every test is skipped and
// the skip is printed, never silent. CI has none of them, so these run by hand before a release (docs/architecture/dictation.md):
//
//   AGETOR_DICTATION_TEST_MODEL=/path/to/ggml-small-q5_1.bin bun test src/bun/dictation/native-helper.test.ts
//
// The stub-driven client tests and the other real-helper cases (R-M4, R-M5, the stdin-closed case at 7 fractions of the load) stay
// in helper.test.ts; this file holds what needs the failure seam's pause (`<site>:<ms>`, see main.cpp) or the late-read seam.
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HELPER_TEST_SEAM_NAME, helperHasTestSeam } from "./seam-probe.ts";

const REPO = path.resolve(import.meta.dir, "..", "..", "..");
const BIN = process.env.AGETOR_DICTATION_TEST_HELPER?.trim() || path.join(REPO, "vendor", "dictation", "agetor-dictation");
const VAD = [path.join(path.dirname(BIN), "silero-vad.bin"), path.join(REPO, "vendor", "dictation", "silero-vad.bin")].find((f) => existsSync(f)) ?? null;
const MODEL_PATH = process.env.AGETOR_DICTATION_TEST_MODEL?.trim() || null;
const isArm64Mac = process.platform === "darwin" && process.arch === "arm64";
const ready = isArm64Mac && existsSync(BIN) && VAD !== null && MODEL_PATH !== null && existsSync(MODEL_PATH) && existsSync("/usr/bin/say") && existsSync("/usr/bin/afconvert");
if (!ready) {
  const why = !isArm64Mac
    ? "this is not an arm64 Mac"
    : !existsSync(BIN) || VAD === null
      ? `no built helper at ${path.relative(REPO, BIN)} (run \`bun run vendor:dictation\`)`
      : MODEL_PATH === null || !existsSync(MODEL_PATH)
        ? `AGETOR_DICTATION_TEST_MODEL ${MODEL_PATH ? `(${MODEL_PATH}) does not exist` : "is not set"}`
        : "/usr/bin/say or /usr/bin/afconvert is missing";
  console.warn(`SKIPPED LOUDLY (native-helper.test.ts): ${why}, so the real-binary checks of R2-S8 (a cancel must not hide an inference failure), R2-S15 (a read error on the last tensor), R2-N5 (a failed speech-detector start does not stick) and the stdin-closed-during-load sweep did not run. They are a manual release check.`);
}
const realTest = ready ? test : test.skip;
// Every case that sets AGETOR_DICTATION_FAIL_INFERENCE needs a development helper: a release build (what `bun run build` leaves in
// vendor/) has no seam, and these cases skip, loudly, instead of failing on a correct binary (R4-S4).
const hasFailureSeam = ready && helperHasTestSeam(BIN);
if (ready && !hasFailureSeam) {
  console.warn(`SKIPPED LOUDLY (native-helper.test.ts, the failure seam): ${path.relative(REPO, BIN)} has no ${HELPER_TEST_SEAM_NAME}, so it is a release build. The cases that inject a failure did not run; build a development helper (\`bun run vendor:dictation\` without AGETOR_RELEASE_BUILD) to run them.`);
}
const seamTest = hasFailureSeam ? test : test.skip;
const LONG = 240_000;

const ROOT = mkdtempSync(path.join(tmpdir(), "agetor-native-helper-"));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const procs = new Set<Helper>();
afterAll(() => {
  for (const h of procs) h.kill();
  procs.clear();
  rmSync(ROOT, { recursive: true, force: true });
});

type Line = Record<string, unknown> & { id?: unknown };

class Helper {
  readonly lines: Line[] = [];
  stderr = "";
  exitCode: number | null = null;
  signalCode: string | null = null;
  private readonly proc: ReturnType<typeof Bun.spawn>;
  private buffer = "";
  readonly sandbox = mkdtempSync(path.join(ROOT, "home-"));

  constructor(extraEnv: Record<string, string> = {}) {
    const env: Record<string, string> = { PATH: "/usr/bin:/bin", HOME: this.sandbox, TMPDIR: this.sandbox, NODE_ENV: "test", AGETOR_DICTATION_TRACE: "1", ...extraEnv };
    this.proc = Bun.spawn([BIN, "--vad", VAD!], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env, cwd: this.sandbox }); // spawn-exempt(test): runs the built helper
    void this.pump(this.proc.stdout as ReadableStream<Uint8Array>, (t) => this.onStdout(t));
    void this.pump(this.proc.stderr as ReadableStream<Uint8Array>, (t) => (this.stderr += t));
    void this.proc.exited.then((code) => {
      this.exitCode = code;
      this.signalCode = this.proc.signalCode;
    });
    procs.add(this);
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
    const sink = this.proc.stdin as { write(d: string | Uint8Array): number; flush(): Promise<number> | number };
    sink.write(JSON.stringify(request) + "\n");
    if (pcm) sink.write(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    await sink.flush();
  }

  sendLoad(id = "load"): Promise<void> {
    return this.send({ id, cmd: "load", path: model().file, bytes: model().bytes, sha256: model().sha256 });
  }

  async load(id = "load"): Promise<Line> {
    await this.sendLoad(id);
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
      await sleep(5);
    }
  }

  async waitStderr(pattern: RegExp, ms = 120_000): Promise<void> {
    const t0 = Date.now();
    while (!pattern.test(this.stderr)) {
      if (this.exitCode !== null) throw new Error(`the helper exited (${this.exitCode}) before stderr matched ${pattern}: ${JSON.stringify(this.stderr)}`);
      if (Date.now() - t0 > ms) throw new Error(`stderr never matched ${pattern}: ${JSON.stringify(this.stderr)}`);
      await sleep(2);
    }
  }

  endInput(): void {
    void (this.proc.stdin as { end(): unknown }).end();
  }

  async exit(ms = 30_000): Promise<number | null> {
    const raced = await Promise.race([this.proc.exited.then(() => "done" as const), sleep(ms).then(() => "late" as const)]);
    if (raced === "late") throw new Error(`the helper did not exit within ${ms} ms; stderr=${JSON.stringify(this.stderr)}`);
    await sleep(20);
    return this.exitCode;
  }

  kill(): void {
    this.proc.kill("SIGKILL");
  }
}

let cachedModel: { file: string; bytes: number; sha256: string } | null = null;
function model(): { file: string; bytes: number; sha256: string } {
  cachedModel ??= { file: MODEL_PATH!, bytes: statSync(MODEL_PATH!).size, sha256: createHash("sha256").update(readFileSync(MODEL_PATH!)).digest("hex") };
  return cachedModel;
}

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

// ------------------------------------------------------------------------------------------------------------ R2-S8

describe("R2-S8: a cancel that lands during a failing inference must not hide the failure", () => {
  // A cancel is answered by the reader thread at once; the worker then finishes its step. Before the fix the worker looked at the
  // cancel first and answered `cancelled`, so a whisper_full that had freed its state (-7) or a detect that failed stayed loaded and
  // the next request ran on it. Now every failing step ends the process (status 1, no signal) whatever the cancel flag says. The
  // seam's pause (`<site>:<ms>`) makes the order deterministic: the helper reaches the failure point, the test waits for the speech
  // detector's trace line (the last thing before the inference), cancels, and the failure is reported only after that.
  const sites = [
    { name: "detect", cmd: "detect" as const, site: "detect:1500", extra: {} },
    { name: "language step of a transcribe", cmd: "transcribe" as const, site: "language:1500", extra: { language: "auto", words: [] } },
    { name: "decode (whisper_full returned -7, state freed)", cmd: "transcribe" as const, site: "decode-freed:1500", extra: { language: "en", words: [] } },
  ];
  for (const c of sites) {
    seamTest(`${c.name}: a cancel during the failure still ends the helper with status 1`, async () => {
      const h = new Helper({ AGETOR_DICTATION_FAIL_INFERENCE: c.site });
      expect(await h.load()).toEqual({ id: "load", ok: true });
      await h.audio(c.cmd, "boom", speak(SENTENCE), c.extra);
      await h.waitStderr(/trace vad \d+ms/);
      await h.send({ id: "stop", cmd: "cancel", target: "boom" });
      expect(await h.answer("stop")).toEqual({ id: "stop", ok: true, found: true });
      // The helper must leave, not carry on with a context that failed: exit status 1 (fail_and_exit), never a signal.
      expect(await h.exit(60_000)).toBe(1);
      expect(h.signalCode).toBeNull();
      expect(h.lines.filter((l) => l.id === "boom")).toEqual([{ id: "boom", error: "cancelled" }]); // the one answer was the reader's
      expect(h.stderr).not.toMatch(/GGML_ASSERT|abort/i);
    }, LONG);
  }

  realTest("control: a cancel mid-decode with no failure is still just `cancelled`, and the same helper keeps working", async () => {
    const h = new Helper();
    expect(await h.load()).toEqual({ id: "load", ok: true });
    await h.audio("transcribe", "a", speak(SENTENCE), { language: "en", words: [] });
    await h.waitStderr(/trace vad \d+ms/); // from here the decode runs
    await h.send({ id: "stop", cmd: "cancel", target: "a" });
    expect(await h.answer("a")).toEqual({ id: "a", error: "cancelled" });
    // The next request is queued behind the aborted decode and answered by the same process: a failure would have ended it.
    await h.audio("transcribe", "b", speak(SENTENCE), { language: "en", words: [] });
    const b = await h.answer("b");
    expect(b).toMatchObject({ ok: true, noSpeech: false, language: "en" });
    expect(String(b.text).length).toBeGreaterThan(10);
    expect(h.exitCode).toBeNull();
  }, LONG);
});

// ----------------------------------------------------------------------------------------------------------- R2-S15

describe("R2-S15: a read error on the last tensor is never a good load", () => {
  seamTest("load-read-last: the load answers `internal` (never ok, never `model-mismatch`), nothing stays loaded and the helper lives on", async () => {
    const h = new Helper({ AGETOR_DICTATION_FAIL_INFERENCE: "load-read-last" });
    // The first pass (the hash) is not touched by the seam, so the file verifies; only whisper.cpp's own last read fails.
    await h.send({ id: "v", cmd: "verify", path: model().file, bytes: model().bytes, sha256: model().sha256 });
    expect(await h.answer("v")).toEqual({ id: "v", ok: true });
    // Before the fix `hash_rest` re-read the failed bytes from the disk, found them intact and passed a model whose last tensor
    // was never filled.
    expect(await h.load("l")).toEqual({ id: "l", error: "internal" });
    await h.audio("detect", "d", speak(SENTENCE));
    expect(await h.answer("d")).toEqual({ id: "d", error: "model-missing" });
    expect(h.exitCode).toBeNull();
    expect(h.stderr).toMatch(/could not read the model/);
  }, LONG);

  realTest("control: without the seam the same model loads and transcribes", async () => {
    const h = new Helper();
    expect(await h.load()).toEqual({ id: "load", ok: true });
    await h.audio("transcribe", "t", speak(SENTENCE), { language: "en", words: [] });
    expect(await h.answer("t")).toMatchObject({ ok: true, noSpeech: false });
  }, LONG);
});

// ------------------------------------------------------------------------------------------------------------- R2-N5

describe("R2-N5: one failed start of the speech detector does not stick for the life of the process", () => {
  seamTest("vad-init-once: the first request answers helper-missing, the next one works", async () => {
    const h = new Helper({ AGETOR_DICTATION_FAIL_INFERENCE: "vad-init-once" });
    expect(await h.load()).toEqual({ id: "load", ok: true });
    await h.audio("transcribe", "first", speak(SENTENCE), { language: "en", words: [] });
    expect(await h.answer("first")).toEqual({ id: "first", error: "helper-missing" });
    await h.audio("transcribe", "second", speak(SENTENCE), { language: "en", words: [] });
    expect(await h.answer("second")).toMatchObject({ ok: true, noSpeech: false });
    await h.audio("detect", "third", speak(SENTENCE));
    expect(await h.answer("third")).toMatchObject({ ok: true, language: "en" });
    expect(h.exitCode).toBeNull();
  }, LONG);
});

// ------------------------------------------------------------------------------------------------------ R-S15 / R2-S12

describe("R-S15 / R2-S12: closing stdin while the model loads, swept over the whole load", () => {
  // A load stopped half way leaves whisper.cpp's Metal buffers half built, and a normal `return` from main runs ggml's static
  // destructors, which abort (SIGABRT). The helper leaves through `_exit(0)`. Where the stop lands depends on the machine, so the
  // stdin is closed right after the hash pass (offset 0: the load has just started) and at fractions of this machine's own
  // measured load time, each point twice. The sweep puts several stops inside the load on any machine, not one lucky one.
  realTest("exits 0 after freeing, never with a signal, whatever the point of the load, and answers the load `cancelled` or ok", async () => {
    // The first load after a build or a reboot also compiles the Metal shaders (seconds); the ones after it do not. The sweep is
    // timed against a warm load, which is what a user's second launch and every load after it costs.
    let loadMs = 0;
    for (let i = 0; i < 2; i++) {
      const timing = new Helper();
      expect(await timing.load()).toEqual({ id: "load", ok: true });
      loadMs = Number(/trace load (\d+)ms/.exec(timing.stderr)?.[1] ?? 0);
      timing.endInput();
      expect(await timing.exit()).toBe(0);
    }
    expect(loadMs).toBeGreaterThan(0);

    const fractions = [0, 0, 0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 1.1];
    const outcomes: string[] = [];
    let stopped = 0;
    for (const fraction of fractions) {
      const h = new Helper();
      await h.sendLoad("ld");
      await h.waitStderr(/trace hash \d+ms/); // the first pass is done: whisper.cpp reads the weights from here
      if (fraction > 0) await sleep(Math.round(loadMs * fraction));
      h.endInput();
      const code = await h.exit();
      const answer = h.lines.find((l) => l.id === "ld");
      outcomes.push(`${fraction}: exit ${code}/${h.signalCode}, load ${JSON.stringify(answer ?? null)}`);
      if (answer?.error === "cancelled") stopped++;
      expect(h.signalCode).toBeNull();
      expect(code).toBe(0);
      expect(h.stderr).not.toMatch(/GGML_ASSERT|abort/i);
      if (answer) expect(answer.error === undefined || answer.error === "cancelled").toBe(true);
    }
    console.log(`R-S15 sweep (load ${loadMs} ms):\n  ${outcomes.join("\n  ")}`);
    // At least some of the stops must really have landed inside the load, or the sweep proves nothing about this machine.
    expect(stopped).toBeGreaterThanOrEqual(3);
  }, 600_000);
});

// ------------------------------------------------------------------------------------------- inputs that worked before

describe("inputs that worked before keep working on the new binary", () => {
  realTest("a clean transcribe and detect, silence (empty), noise (no text), and stdin closed after the load", async () => {
    const h = new Helper();
    expect(await h.load()).toEqual({ id: "load", ok: true });
    await h.audio("detect", "d", speak(SENTENCE));
    expect(await h.answer("d")).toMatchObject({ ok: true, language: "en" });
    await h.audio("transcribe", "t", speak(SENTENCE), { language: "auto", words: [] });
    const t = await h.answer("t");
    expect(t).toMatchObject({ ok: true, noSpeech: false, language: "en" });
    expect(String(t.text).length).toBeGreaterThan(10);
    await h.audio("transcribe", "sil", silenceOf(5), { language: "auto", words: [] });
    expect(await h.answer("sil")).toEqual({ id: "sil", ok: true, text: "", language: null, noSpeech: true });
    await h.audio("transcribe", "noise", noiseOf(5), { language: "auto", words: [] });
    expect(await h.answer("noise")).toMatchObject({ ok: true, text: "", noSpeech: true });
    expect(h.exitCode).toBeNull();
    h.endInput();
    expect(await h.exit()).toBe(0);
    expect(h.signalCode).toBeNull();
  }, LONG);
});
