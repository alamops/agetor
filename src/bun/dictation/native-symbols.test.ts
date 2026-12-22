// R5-M3, R5-N7 and R5-N8 of docs/plans/agetor-whisper-review-5.md, and R6-S1 of docs/plans/agetor-whisper-review-6.md, in
// native/dictation/main.cpp.
//
//   R6-S1  an expected word that is a file name with brackets (`[id].tsx`, `report (1).pdf`) frees `[ ] ( )` for the whole recording,
//          and with the Light model noise then types `[MUSIC PLAYING]` or the prompt's own word list. Silence or noise never becomes a
//          caption, whatever words are expected: a segment can't START with one of the marks captions are made of.
//
//   R5-M3  a word the user told Agetor to expect (`C#`, `snake_case`, `feature/agetor-whisper`, `CI/CD`) must be possible to write,
//          while silence and noise must not start producing captions such as "[Music]". `suppress_nst = true` forbade every
//          stand-alone symbol token for every word; the helper now suppresses the same token set itself, minus the tokens its
//          accepted prompt words need.
//   R5-N7  the helper never loads a library or runs a program named by its environment (ANEFORGE_DYLIB / ANEFORGE_ENCODER, ...).
//   R5-N8  a load that fails after whisper.cpp allocated the model's buffers leaks them (whisper does `delete ctx` without freeing
//          them), so the helper answers and exits instead of carrying on.
//
// Two halves:
//   1. MODEL-FREE (runs everywhere there is a C++ compiler, i.e. any Mac): the symbol policy is a pure function inside main.cpp
//      between the `BEGIN symbol-policy` and `END symbol-policy` markers. This file compiles that region on its own with clang++
//      and drives it, so the code under test is the helper's own code, not a copy. It also pins the token list to the whisper.cpp
//      checkout the helper is built against (when the build cache is present).
//   2. REAL MODEL (an arm64 Mac, a built helper, AGETOR_DICTATION_TEST_MODEL, `say`, `afconvert`): the same rules through the real
//      binary. Without them these tests are skipped and the skip is PRINTED, never silent. A release helper has no failure seam, so
//      the N8 case skips, loudly, on one (run `bun run vendor:dictation` without AGETOR_RELEASE_BUILD first).
//
//   AGETOR_DICTATION_TEST_MODEL=/path/to/ggml-small-q5_1.bin bun test src/bun/dictation/native-symbols.test.ts
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HELPER_TEST_SEAM_NAME, helperHasTestSeam } from "./seam-probe.ts";

const REPO = path.resolve(import.meta.dir, "..", "..", "..");
const MAIN_CPP = path.join(REPO, "native", "dictation", "main.cpp");
const WHISPER_SRC = path.join(REPO, ".cache", "dictation-build", "whisper.cpp", "src", "whisper.cpp");
const ROOT = mkdtempSync(path.join(tmpdir(), "agetor-native-symbols-"));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const isArm64Mac = process.platform === "darwin" && process.arch === "arm64";
const CLANG = ["/usr/bin/clang++", "/opt/homebrew/bin/clang++"].find((c) => existsSync(c)) ?? null;

// ---------------------------------------------------------------------------------------------------- 1. the policy, model-free

const BEGIN = "// ---- BEGIN symbol-policy";
const END = "// ---- END symbol-policy";

/** The text of main.cpp between the two markers, or an error saying which marker is missing. */
function policySource(): string {
  const src = readFileSync(MAIN_CPP, "utf8");
  const a = src.indexOf(BEGIN);
  const b = src.indexOf(END);
  if (a < 0 || b < 0 || b < a) throw new Error(`main.cpp has no "${BEGIN}" ... "${END}" region`);
  return src.slice(a, b);
}

const END_OF_LIST = "end of list";
let driverBin: string | null = null;
/** Compiles the policy region with a tiny driver once: `driver <out file> <word>...` writes the suppressed token strings to the file, one
 *  per line, in brackets, then END_OF_LIST. */
function driver(): string {
  if (driverBin) return driverBin;
  if (CLANG === null) throw new Error("no clang++ (install the Xcode command line tools)");
  const dir = mkdtempSync(path.join(ROOT, "driver-"));
  const cpp = path.join(dir, "driver.cpp");
  writeFileSync(
    cpp,
    [
      "#include <algorithm>",
      "#include <cstdio>",
      "#include <string>",
      "#include <unordered_set>",
      "#include <vector>",
      "namespace {",
      policySource(),
      "}",
      "int main(int argc, char ** argv) {",
      "  if (argc < 2) return 2;",
      '  FILE * out = fopen(argv[1], "w");',
      "  if (!out) return 3;",
      "  std::vector<std::string> words;",
      "  for (int i = 2; i < argc; i++) words.push_back(argv[i]);",
      '  const bool start = words.size() == 1 && words[0] == "--segment-start";',
      '  for (const auto & t : start ? segment_start_tokens() : suppressed_nst_tokens(words)) fprintf(out, "[%s]\\n", t.c_str());',
      `  fputs("${END_OF_LIST}\\n", out);`,
      "  return fclose(out) == 0 ? 0 : 4;",
      "}",
      "",
    ].join("\n"),
  );
  const out = path.join(dir, "driver");
  const built = Bun.spawnSync([CLANG, "-std=c++17", "-Wall", "-Werror", "-O0", cpp, "-o", out], { stdout: "pipe", stderr: "pipe" }); // spawn-exempt(test): compiles the policy region
  if (built.exitCode !== 0) throw new Error(`the symbol-policy region did not compile:\n${built.stderr.toString()}`);
  driverBin = out;
  return out;
}

let driverRuns = 0;
/** Runs the driver and returns the whole list it wrote. The list goes through a file, not stdout: in CI on a Mac a run
 *  that exited 0 once gave a list without `/`, which the policy can't do, so part of its output was most likely lost. A list without its
 *  last line is an error of its own. */
function runDriver(args: string[]): string[] {
  const bin = driver();
  const file = path.join(path.dirname(bin), `list-${(driverRuns += 1)}.txt`);
  const r = Bun.spawnSync([bin, file, ...args], { stdout: "ignore", stderr: "pipe" }); // spawn-exempt(test): runs the compiled policy
  if (r.exitCode !== 0) throw new Error(`the driver failed (exit ${r.exitCode}, signal ${r.signalCode ?? "none"}): ${r.stderr.toString()}`);
  const lines = readFileSync(file, "utf8").split("\n").filter((l) => l.length > 0);
  if (lines.pop() !== END_OF_LIST) throw new Error(`the driver's list is incomplete (${lines.length} lines read)`);
  return lines.map((l) => l.slice(1, -1));
}

/** The tokens the decoder may never START a segment with, whatever the accepted words are (R6-S1). */
const segmentStartTokens = (): string[] => runDriver(["--segment-start"]);

/** What the helper suppresses when `words` are the accepted prompt words, as an array of token strings. */
const suppressedFor = (words: string[]): string[] => runDriver(words);

/** whisper.cpp's own set, read from the vendored source the helper is built against: each `non_speech_tokens` entry and its
 * leading-space form, then ` -` and ` '`. */
function upstreamSet(): string[] | null {
  if (!existsSync(WHISPER_SRC)) return null;
  const src = readFileSync(WHISPER_SRC, "utf8");
  const m = /static const std::vector<std::string> non_speech_tokens = \{([\s\S]*?)\};/.exec(src);
  if (!m) throw new Error("whisper.cpp no longer has a non_speech_tokens list: the pinned source changed");
  const entries = [...m[1]!.matchAll(/"((?:\\.|[^"\\])*)"/g)].map((e) => JSON.parse(`"${e[1]}"`) as string);
  const out: string[] = [];
  for (const t of entries) out.push(t, ` ${t}`);
  out.push(" -", " '");
  return out;
}

const unavailable = CLANG === null || !isArm64Mac;
if (unavailable) {
  console.warn(`SKIPPED LOUDLY (native-symbols.test.ts, the symbol policy): ${CLANG === null ? "no clang++" : "this is not an arm64 Mac"}, so the model-free checks of R5-M3 did not run.`);
}
const policyTest = unavailable ? test.skip : test;

describe("R5-M3: the helper's symbol policy (the code in main.cpp, compiled on its own)", () => {
  // The first test used to pay for the clang++ compile inside bun's 5 s test timeout, which a loaded Mac misses.
  beforeAll(() => { if (!unavailable) driver(); }, 120_000);
  policyTest("with no accepted word the suppressed set is exactly whisper.cpp's suppress_nst set (silence and noise behave as before)", () => {
    const none = suppressedFor([]);
    expect(none.length).toBeGreaterThan(100);
    expect(new Set(none).size).toBe(none.length);
    // The symbols a caption or a stray mark is made of stay forbidden.
    for (const t of ["[", " [", "]", "(", " (", ")", "♪", " ♪", "#", " #", "_", "/", " /", "*", "<", ">", "{", "}", "|", "~", "`", '"', " -", " '"]) {
      expect(none).toContain(t);
    }
    // The hyphen and the apostrophe inside a word are not in the set (only their word-initial forms).
    expect(none).not.toContain("-");
    expect(none).not.toContain("'");
    // Ordinary words never change it.
    expect(suppressedFor(["Agetor", "Kubernetes", "New York"])).toEqual(none);
  });

  policyTest("the set equals the one in the whisper.cpp the helper is built against (a new pin that changes the list fails here)", () => {
    const up = upstreamSet();
    if (up === null) {
      console.warn(`SKIPPED LOUDLY (native-symbols.test.ts, the pinned list): ${path.relative(REPO, WHISPER_SRC)} is not there (run \`bun run vendor:dictation\` once), so the helper's copy of non_speech_tokens was not compared with whisper.cpp's.`);
      return;
    }
    expect(up.length).toBeGreaterThan(100);
    expect([...suppressedFor([])].sort()).toEqual([...new Set(up)].sort());
  });

  // One row per expected word the review named, plus the siblings. `lifted` leave the set, `kept` stay in it.
  const rows: { word: string; lifted: string[]; kept: string[] }[] = [
    { word: "C#", lifted: ["#"], kept: [" #", "[", "(", "_", "/", "*"] },
    { word: "F#", lifted: ["#"], kept: [" #", "["] },
    { word: "snake_case", lifted: ["_"], kept: [" _", "#", "[", "/"] },
    { word: "feature/agetor-whisper", lifted: ["/"], kept: [" /", "#", "_", "[", " -"] },
    { word: "CI/CD", lifted: ["/"], kept: [" /", "#", "_"] },
    { word: "C++", lifted: ["+"], kept: [" +", "#", "["] },
    { word: "@alice", lifted: ["@", " @"], kept: ["#", "_", "[", " /"] }, // the symbol starts the word: the spaced form is needed too
    { word: "--force", lifted: ["--", " --", " -"], kept: ["---", " ---", "[", "#"] },
    { word: "arr[0]", lifted: ["[", "]"], kept: [" [", " ]", "(", "#"] },
    { word: "say \"hi\"", lifted: ['"', ' "'], kept: ["#", "["] }, // a symbol that starts a later part of a phrase counts as word-initial
  ];
  for (const row of rows) {
    policyTest(`${JSON.stringify(row.word)}: ${row.lifted.map((t) => JSON.stringify(t)).join(", ")} can be written, ${row.kept.map((t) => JSON.stringify(t)).join(", ")} still cannot`, () => {
      const set = new Set(suppressedFor([row.word]));
      expect(row.lifted.length).toBeGreaterThan(0);
      for (const t of row.lifted) expect([t, set.has(t)]).toEqual([t, false]);
      for (const t of row.kept) expect([t, set.has(t)]).toEqual([t, true]);
      // Exactly the lifted symbols differ from the baseline: nothing else is allowed through by accident.
      const base = new Set(suppressedFor([]));
      const lifted = [...base].filter((t) => !set.has(t)).sort();
      expect(lifted).toEqual([...row.lifted].sort());
      expect([...set].filter((t) => !base.has(t))).toEqual([]);
    });
  }

  policyTest("R6-S1: a segment can't start with the marks captions are made of, and that holds for every accepted word", () => {
    const start = segmentStartTokens();
    for (const t of ["(", " (", "[", " [", "*", " *", "\u266a", " \u266a", "((", " ((", "[[", " [[", "\u266a\u266a", " \u266a\u266a"]) expect(start).toContain(t);
    // Only those marks: a word that starts with `#`, `/`, `_`, a quote or a hyphen is untouched.
    for (const t of ["#", " #", "/", " /", "_", " _", "\"", " \"", " -", "@", "<", "~", "`"]) expect([t, start.includes(t)]).toEqual([t, false]);
    expect(new Set(start).size).toBe(start.length);
    // Each one is a token the policy knows (so the vocabulary scan finds its id), and one a word like `[id].tsx` would lift mid-sentence.
    const base = new Set(suppressedFor([]));
    for (const t of start) expect([t, base.has(t)]).toEqual([t, true]);
    const lifted = new Set(suppressedFor(["[id].tsx", "report (1).pdf"]));
    expect(lifted.has("[")).toBe(false);
    expect(lifted.has("(")).toBe(false);
    // Whatever the words, the start set is the same (it takes no argument): the filter applies it on top of the lifted set.
    expect(segmentStartTokens()).toEqual(start);
  });

  policyTest("every symbol of several words is lifted, and a word that is not in the list lifts nothing", () => {
    const set = new Set(suppressedFor(["C#", "snake_case", "feature/agetor-whisper"]));
    for (const t of ["#", "_", "/"]) expect(set.has(t)).toBe(false);
    for (const t of [" #", " _", " /", "[", "("]) expect(set.has(t)).toBe(true);
    const base = suppressedFor([]);
    expect(suppressedFor([]).length - suppressedFor(["C#"]).length).toBe(1);
    expect(base.length).toBeGreaterThan(suppressedFor(["C#", "snake_case"]).length);
  });
});

// -------------------------------------------------------------------------------------------------------- 2. the real binary

const BIN = process.env.AGETOR_DICTATION_TEST_HELPER?.trim() || path.join(REPO, "vendor", "dictation", "agetor-dictation");
const VAD = [path.join(path.dirname(BIN), "silero-vad.bin"), path.join(REPO, "vendor", "dictation", "silero-vad.bin")].find((f) => existsSync(f)) ?? null;
const MODEL_PATH = process.env.AGETOR_DICTATION_TEST_MODEL?.trim() || null;
const ready = isArm64Mac && existsSync(BIN) && VAD !== null && MODEL_PATH !== null && existsSync(MODEL_PATH) && existsSync("/usr/bin/say") && existsSync("/usr/bin/afconvert");
if (!ready) {
  const why = !isArm64Mac
    ? "this is not an arm64 Mac"
    : !existsSync(BIN) || VAD === null
      ? `no built helper at ${path.relative(REPO, BIN)} (run \`bun run vendor:dictation\`)`
      : MODEL_PATH === null || !existsSync(MODEL_PATH)
        ? `AGETOR_DICTATION_TEST_MODEL ${MODEL_PATH ? `(${MODEL_PATH}) does not exist` : "is not set"}`
        : "/usr/bin/say or /usr/bin/afconvert is missing";
  console.warn(`SKIPPED LOUDLY (native-symbols.test.ts, the real helper): ${why}, so the real-model checks of R5-M3 (expected words with symbols are written, silence and noise stay empty), R5-N7 (no library from the environment) and R5-N8 (a failed load exits) did not run. They are a manual release check.`);
}
const realTest = ready ? test : test.skip;
const hasFailureSeam = ready && helperHasTestSeam(BIN);
if (ready && !hasFailureSeam) {
  console.warn(`SKIPPED LOUDLY (native-symbols.test.ts, the failure seam): ${path.relative(REPO, BIN)} has no ${HELPER_TEST_SEAM_NAME}, so it is a release build. The R5-N8 case did not run; build a development helper (\`bun run vendor:dictation\` without AGETOR_RELEASE_BUILD) to run it.`);
}
const seamTest = hasFailureSeam ? test : test.skip;
const LONG = 240_000;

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
    const env: Record<string, string> = { PATH: "/usr/bin:/bin", HOME: this.sandbox, TMPDIR: this.sandbox, NODE_ENV: "test", ...extraEnv };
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

  async load(): Promise<Line> {
    const m = model();
    await this.send({ id: "load", cmd: "load", path: m.file, bytes: m.bytes, sha256: m.sha256 });
    return this.answer("load", 120_000);
  }

  async transcribe(id: string, pcm: Int16Array, words: string[], language = "en"): Promise<Line> {
    await this.send({ id, cmd: "transcribe", bytes: pcm.byteLength, language, words }, pcm);
    return this.answer(id, 120_000);
  }

  async answer(id: string, ms = 120_000): Promise<Line> {
    const t0 = Date.now();
    for (;;) {
      const hit = this.lines.find((l) => l.id === id);
      if (hit) return hit;
      if (this.exitCode !== null) {
        await sleep(30);
        const late = this.lines.find((l) => l.id === id);
        if (late) return late;
        throw new Error(`the helper exited (${this.exitCode}/${this.signalCode}) before answering ${id}; stderr=${JSON.stringify(this.stderr)}`);
      }
      if (Date.now() - t0 > ms) throw new Error(`no answer for ${id} within ${ms} ms; stderr=${JSON.stringify(this.stderr)}`);
      await sleep(10);
    }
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

const procs = new Set<Helper>();
afterEach(() => {
  for (const h of procs) h.kill();
  procs.clear();
});

let realModel: { file: string; bytes: number; sha256: string } | null = null;
function model(): { file: string; bytes: number; sha256: string } {
  realModel ??= { file: MODEL_PATH!, bytes: statSync(MODEL_PATH!).size, sha256: createHash("sha256").update(readFileSync(MODEL_PATH!)).digest("hex") };
  return realModel;
}

/** Speech from macOS `say`, as 16 kHz mono s16le (the same recipe as helper.test.ts). */
const speechCache = new Map<string, Int16Array>();
function speak(text: string, voice?: string): Int16Array {
  const key = `${voice ?? ""}|${text}`;
  const hit = speechCache.get(key);
  if (hit) return hit;
  const dir = mkdtempSync(path.join(ROOT, "say-"));
  const aiff = path.join(dir, "s.aiff");
  const wav = path.join(dir, "s.wav");
  const say = Bun.spawnSync(["/usr/bin/say", ...(voice ? ["-v", voice] : []), "-o", aiff, text], { stdout: "pipe", stderr: "pipe" }); // spawn-exempt(test): makes speech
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
      speechCache.set(key, pcm);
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
/** The same noise helper.test.ts's R-M5 check uses. */
function noiseOf(seconds: number): Int16Array {
  const out = new Int16Array(Math.round(seconds * 16000));
  let s = 0x2545f491;
  for (let i = 0; i < out.length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out[i] = ((s >>> 16) - 32768) / 3;
  }
  return out;
}

describe("R5-M3, the real helper: an expected word with a symbol is written as spelled", () => {
  // The spoken form is what a person says; the expected word is what they told Agetor to expect. Without the word in the prompt the
  // model writes the spoken form (`C sharp`); with it, it must be able to write the symbol (it used to be forbidden outright).
  const cases = [
    { say: "I mostly write code in C sharp these days.", word: "C#", expect: /C#/ },
    { say: "Rename it to snake underscore case in the config file.", word: "snake_case", expect: /snake_case/ },
    { say: "Push to the branch feature slash agetor dash whisper tonight.", word: "feature/agetor-whisper", expect: /feature\/agetor-whisper/ },
    { say: "The CI CD pipeline is green again.", word: "CI/CD", expect: /CI\/CD/ },
    { say: "I mostly write code in C plus plus these days.", word: "C++", expect: /C\+\+/ },
  ] as const;
  for (const c of cases) {
    realTest(`${JSON.stringify(c.word)} comes out as spelled when it is an accepted prompt word`, async () => {
      const h = new Helper();
      expect(await h.load()).toEqual({ id: "load", ok: true });
      const got = await h.transcribe("t", speak(c.say), [c.word]);
      expect(got).toMatchObject({ ok: true, noSpeech: false });
      expect(String(got.text)).toMatch(c.expect);
    }, LONG);
  }

  realTest("with no expected word a stray symbol is still never written (the silence and noise checks of R-M5, plus a spoken URL)", async () => {
    const h = new Helper();
    expect(await h.load()).toEqual({ id: "load", ok: true });
    expect(await h.transcribe("sil", silenceOf(5), [], "auto")).toEqual({ id: "sil", ok: true, text: "", language: null, noSpeech: true });
    expect(await h.transcribe("noise", noiseOf(5), [], "auto")).toMatchObject({ ok: true, text: "", noSpeech: true });
    // With the flag fully off (the review's measurement), this came out as `http:\localhost4317`.
    const url = await h.transcribe("url", speak("Open http colon slash slash localhost colon four three one seven in the browser."), []);
    expect(url).toMatchObject({ ok: true, noSpeech: false });
    expect(String(url.text)).not.toMatch(/[\\#_*<>{}|~^`@[\]]/);
  }, LONG);

  realTest("an expected word with one symbol does not let the others in: `C#` lifts `#` only", async () => {
    const h = new Helper();
    expect(await h.load()).toEqual({ id: "load", ok: true });
    const got = await h.transcribe("url", speak("Open http colon slash slash localhost colon four three one seven in the browser."), ["C#"]);
    expect(got).toMatchObject({ ok: true, noSpeech: false });
    expect(String(got.text)).not.toMatch(/[\\_*<>{}|~^`@[\]]/);
  }, LONG);
});

/** A macOS system sound (an alert) as 16 kHz mono s16le, converted the same way as `speak`. */
const soundCache = new Map<string, Int16Array>();
function systemSound(name: string): Int16Array {
  const hit = soundCache.get(name);
  if (hit) return hit;
  const src = `/System/Library/Sounds/${name}.aiff`;
  if (!existsSync(src)) throw new Error(`no system sound ${name}`);
  const dir = mkdtempSync(path.join(ROOT, "sound-"));
  const wav = path.join(dir, "s.wav");
  const conv = Bun.spawnSync(["/usr/bin/afconvert", "-f", "WAVE", "-d", "LEI16@16000", "-c", "1", src, wav], { stdout: "pipe", stderr: "pipe" }); // spawn-exempt(test): converts a system sound
  if (conv.exitCode !== 0) throw new Error(`could not convert ${name}: ${conv.stderr.toString()}`);
  const b = readFileSync(wav);
  let off = 12;
  while (off + 8 <= b.length) {
    const id = b.toString("ascii", off, off + 4);
    const size = b.readUInt32LE(off + 4);
    if (id === "data") {
      const n = Math.min(size, b.length - off - 8) & ~1;
      const pcm = new Int16Array(b.buffer.slice(b.byteOffset + off + 8, b.byteOffset + off + 8 + n));
      soundCache.set(name, pcm);
      return pcm;
    }
    off += 8 + size + (size & 1);
  }
  throw new Error("the converted sound has no data chunk");
}
/** A plain arpeggio of sine tones: music with no words in it. */
function musicOf(seconds: number): Int16Array {
  const out = new Int16Array(Math.round(seconds * 16000));
  const notes = [261.63, 329.63, 392, 523.25];
  for (let i = 0; i < out.length; i++) {
    const note = notes[Math.floor(i / 4000) % notes.length]!;
    out[i] = Math.round(9000 * Math.sin((2 * Math.PI * note * i) / 16000) + 5000 * Math.sin((2 * Math.PI * note * 1.5 * i) / 16000));
  }
  return out;
}

describe("R6-S1, the real helper: an expected word with brackets never turns silence or noise into a caption", () => {
  // File names get into the expected words without the user choosing them (attached files, `@` tokens). `report (1).pdf` frees `(` and
  // `)`, `[id].tsx` frees `[` and `]`: with the Light model that used to type `(1)pdf, git, GitLab, ...` or `[MUSIC PLAYING]`.
  const CAPTION = /[[\]()*\u266a]/;
  const wordLists = [["report (1).pdf"], ["[id].tsx"], ["report (1).pdf", "[id].tsx", "C#"]];
  for (const words of wordLists) {
    realTest(`${JSON.stringify(words)}: system alerts and noise stay empty, and music between two sentences adds no caption`, async () => {
      const h = new Helper();
      expect(await h.load()).toEqual({ id: "load", ok: true });
      for (const sound of ["Submarine", "Glass", "Funk", "Ping"]) {
        const got = await h.transcribe(`s-${sound}`, systemSound(sound), words, "auto");
        expect([sound, got.ok, CAPTION.test(String(got.text ?? ""))]).toEqual([sound, true, false]);
      }
      const noise = await h.transcribe("noise", noiseOf(5), words, "auto");
      expect(noise).toMatchObject({ ok: true, noSpeech: true });
      const clip = join(speak("Please fix the login bug."), silenceOf(0.4), musicOf(6), silenceOf(0.4), speak("Then run the tests."));
      const got = await h.transcribe("mixed", clip, words, "en");
      expect(got).toMatchObject({ ok: true, noSpeech: false });
      expect(String(got.text)).toMatch(/login bug/i);
      expect(String(got.text)).toMatch(/run the tests/i);
      expect(String(got.text)).not.toMatch(CAPTION);
      const hum = await h.transcribe("hum", speak("Hmm. Uh. Um. Mmm."), words, "en");
      expect([hum.ok, CAPTION.test(String(hum.text ?? ""))]).toEqual([true, false]);
    }, LONG);
  }
});

describe("R5-N7: the helper never loads a library named by its environment", () => {
  realTest("ANEFORGE_ENCODER and ANEFORGE_DYLIB set in the helper's environment change nothing: the model loads and no library is opened", async () => {
    // whisper.cpp v1.9.6 dlopen()s ANEFORGE_DYLIB when ANEFORGE_ENCODER is set, and fails the load if that does not work: a library
    // that does not exist makes the old helper answer `internal` (and print "aneforge: dlopen"); a real one would run its code.
    const h = new Helper({ ANEFORGE_ENCODER: path.join(ROOT, "no-such-bundle"), ANEFORGE_DYLIB: path.join(ROOT, "no-such.dylib") });
    expect(await h.load()).toEqual({ id: "load", ok: true });
    expect(h.stderr).not.toMatch(/aneforge/i);
    const got = await h.transcribe("t", speak("The quick brown fox jumps over the lazy dog."), []);
    expect(got).toMatchObject({ ok: true, noSpeech: false });
  }, LONG);

  realTest("the other variables that make ggml run a program or write a file are dropped too", async () => {
    // GGML_BACKTRACE_LLDB makes an abort fork and exec gdb/lldb from PATH; GGML_METAL_CAPTURE_COMPUTE writes a GPU trace of the audio.
    // The helper reads neither: a capture request writes no /tmp/perf-metal-<pid>.gputrace file.
    const h = new Helper({ GGML_BACKTRACE_LLDB: "1", GGML_METAL_CAPTURE_COMPUTE: "1" });
    expect(await h.load()).toEqual({ id: "load", ok: true });
    const got = await h.transcribe("t", speak("The quick brown fox jumps over the lazy dog."), []);
    expect(got).toMatchObject({ ok: true, noSpeech: false });
    expect(h.stderr).not.toMatch(/capture/i);
  }, LONG);
});

describe("R5-N8: a load that fails inside whisper.cpp does not leave the model's buffers behind", () => {
  seamTest("a read error before the last tensor answers `internal` and the helper exits (whisper.cpp cannot free what it allocated)", async () => {
    const h = new Helper({ AGETOR_DICTATION_FAIL_INFERENCE: "load-read-early" });
    expect(await h.load()).toEqual({ id: "load", error: "internal" });
    expect(await h.exit()).toBe(1);
    expect(h.signalCode).toBeNull();
    expect(h.lines.filter((l) => l.id === "load")).toHaveLength(1);
    expect(h.stderr).not.toMatch(/GGML_ASSERT|abort/i);
  }, LONG);
});
