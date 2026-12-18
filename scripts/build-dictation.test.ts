// TT1 (docs/plans/agetor-whisper.md section 5): the dictation helper, built by scripts/build-dictation.ts from native/dictation/main.cpp.
//
// Three layers, and each says out loud when it does not run:
//   1. the script's pure helpers and its two no-cmake exits (always run on macOS);
//   2. the REAL built helper (vendor/dictation/agetor-dictation): its binary properties and its stdin/stdout protocol, which needs no
//      model (skipped with a printed reason when the helper was never built, e.g. a checkout without cmake);
//   3. the real-model half, which runs only when AGETOR_DICTATION_TEST_MODEL points at a ggml Whisper file (clips are read only from
//      the directory AGETOR_DICTATION_TEST_CLIPS names: pt.pcm, en.pcm, zh.pcm and short.pcm, raw s16le 16 kHz mono).
//
// AGETOR_DICTATION_TEST_HELPER points the same tests at another build of the helper (a `--out` build, or a deliberately broken copy
// to watch a test fail). Unset, they test vendor/dictation/agetor-dictation.
//
// Every spawned helper gets a pinned HOME and TMPDIR under a temp dir and a minimal environment, so the developer's own files and
// settings are never read. The helper never writes a file, so nothing here needs more than the temp dir.

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, cpSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import {
  DEPLOYMENT_TARGET,
  HELPER_NAME,
  LICENSES_NAME,
  MISSING_CMAKE_RELEASE_MESSAGE,
  STAMP_NAME,
  VAD_BYTES,
  VAD_NAME,
  VAD_SHA256,
  WHISPER_CPP_COMMIT,
  buildStamp,
  stampConfigArgs,
  cmakeCacheIsStale,
  cmakeConfigureArgs,
  dropStaleCmakeCache,
  findPathLeak,
  isReleaseBuild,
  minimumOs,
  nonSystemLibraries,
  prefixMapFlags,
  resolveCmake,
  sha256Hex,
} from "./build-dictation.ts";

const REPO = path.resolve(import.meta.dir, "..");
/** The prefix of a macOS home folder: a build path the helper must not carry. Built from parts so this file holds no such path itself. */
const HOME_PREFIX = ["", "Users", ""].join("/");
const VENDOR = path.join(REPO, "vendor", "dictation");
const HELPER = process.env.AGETOR_DICTATION_TEST_HELPER?.trim() || path.join(VENDOR, HELPER_NAME);
const VAD = path.join(VENDOR, VAD_NAME);
const isArm64Mac = process.platform === "darwin" && process.arch === "arm64";
const hasHelper = isArm64Mac && existsSync(HELPER) && existsSync(VAD);

const MODEL = process.env.AGETOR_DICTATION_TEST_MODEL?.trim() || null;
const CLIPS = process.env.AGETOR_DICTATION_TEST_CLIPS?.trim() || null;
const hasModel = hasHelper && MODEL !== null && existsSync(MODEL);
const hasClips = hasModel && CLIPS !== null && ["pt", "en", "zh", "short"].every((n) => existsSync(path.join(CLIPS, `${n}.pcm`)));

if (!hasHelper && process.env.CI === "true" && isArm64Mac) {
  // A CI box that should have built the helper must not pass by skipping (plan §5),
  // the same rule build-keyhelper.test.ts applies to swiftc.
  test("the built helper is required under CI", () => {
    throw new Error(`no built helper at ${path.relative(REPO, HELPER)} but CI=true (run \`bun run vendor:dictation\`; it needs cmake)`);
  });
}

if (!hasHelper) {
  console.warn(`SKIPPED LOUDLY (TT1): ${!isArm64Mac ? "this is not an arm64 Mac" : `no built helper at ${path.relative(REPO, HELPER)} (run \`bun run vendor:dictation\`; it needs cmake)`}, so the helper's binary and protocol tests did not run.`);
} else if (!hasModel) {
  console.warn(`SKIPPED LOUDLY (TT1): AGETOR_DICTATION_TEST_MODEL ${MODEL ? `(${MODEL}) does not exist` : "is not set"}, so the real-model tests (language detection, transcription, silence, noise, cancel mid-decode) did not run.`);
} else if (!hasClips) {
  console.warn("SKIPPED LOUDLY (TT1): AGETOR_DICTATION_TEST_CLIPS is not set to a folder holding pt.pcm, en.pcm, zh.pcm and short.pcm, so the clip-based real-model tests did not run (silence, noise and cancel still run).");
}

const real = hasHelper ? test : test.skip;
const withModel = hasModel ? test : test.skip;
const withClips = hasClips ? test : test.skip;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** A generous per-test bound: this machine is often heavily loaded. */
const LONG = 120_000;

// ----------------------------------------------------------------------------------------------------------- temp dirs

const tempDirs: string[] = [];
function tempDir(prefix = "agt-dictation-test-"): string {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// ------------------------------------------------------------------------------------------------------ helper client

type Line = Record<string, unknown> & { id?: unknown };

/** A running helper with a pinned environment: every stdout line is parsed (a non-JSON line is recorded as junk), stderr is kept. */
class Helper {
  readonly lines: Line[] = [];
  readonly junk: string[] = [];
  stderr = "";
  exitCode: number | null = null;
  private readonly proc;
  /** HOME, TMPDIR and the working directory of this helper. It must stay empty: the helper writes no file. */
  readonly sandbox = tempDir("agt-dictation-home-");

  constructor(args: string[] = ["--vad", VAD], extraEnv: Record<string, string> = {}) {
    const env: Record<string, string> = { PATH: "/usr/bin:/bin", HOME: this.sandbox, TMPDIR: this.sandbox, ...extraEnv };
    this.proc = Bun.spawn([HELPER, ...args], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env, cwd: this.sandbox }); // spawn-exempt(test): runs the built helper
    void this.pump(this.proc.stdout, (chunk) => this.onStdout(chunk));
    void this.pump(this.proc.stderr, (chunk) => (this.stderr += chunk));
    void this.proc.exited.then((code) => {
      this.exitCode = code;
    });
    live.add(this);
  }

  private buffer = "";
  private async pump(stream: ReadableStream<Uint8Array>, on: (text: string) => void): Promise<void> {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of stream) on(decoder.decode(chunk, { stream: true }));
    } catch {
      // the process went away
    }
  }
  private onStdout(text: string): void {
    this.buffer += text;
    let i: number;
    while ((i = this.buffer.indexOf("\n")) >= 0) {
      const raw = this.buffer.slice(0, i);
      this.buffer = this.buffer.slice(i + 1);
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) this.lines.push(parsed as Line);
        else this.junk.push(raw);
      } catch {
        this.junk.push(raw);
      }
    }
  }

  /** One request line, then the raw audio bytes it announces (when any). */
  async send(request: Record<string, unknown>, pcm?: Uint8Array): Promise<void> {
    await this.raw(JSON.stringify(request) + "\n");
    if (pcm) await this.raw(pcm);
  }
  async raw(data: string | Uint8Array): Promise<void> {
    this.proc.stdin.write(data);
    await this.proc.stdin.flush();
  }
  /** A `detect` or `transcribe` request carrying `pcm` (its `bytes` is the real length unless overridden). */
  async audio(cmd: "detect" | "transcribe", id: unknown, pcm: Int16Array | Uint8Array, extra: Record<string, unknown> = {}): Promise<void> {
    const bytes = pcm instanceof Int16Array ? new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength) : pcm;
    await this.send({ id, cmd, bytes: bytes.byteLength, ...extra }, bytes);
  }
  /** Waits until the process has spent `seconds` of CPU: a hash or a decode is under way (a positive signal, not a guess at timing). */
  async waitUntilBusy(seconds = 0.3, ms = 30_000): Promise<void> {
    const t0 = Date.now();
    for (;;) {
      const m = /(\d+):(\d+(?:\.\d+)?)/.exec(await this.ps("time="));
      if (m && Number(m[1]) * 60 + Number(m[2]) >= seconds) return;
      if (this.exitCode !== null) throw new Error(`the helper exited (${this.exitCode}) before it got busy`);
      if (Date.now() - t0 > ms) throw new Error(`the helper was not busy after ${ms} ms (ps: ${JSON.stringify(await this.ps("stat=,time="))})`);
      await sleep(20);
    }
  }
  /** One `ps` column set for this helper. Asynchronous and bounded: a `spawnSync` that a loaded runner stalls
   *  would freeze the event loop, so no test timeout could fire and the whole job would hang until CI cancels it. */
  async ps(columns: string): Promise<string> {
    const ps = Bun.spawn(["ps", "-o", columns, "-p", String(this.proc.pid)], { stdout: "pipe", stderr: "pipe" }); // spawn-exempt(test): reads a CPU clock
    const timer = setTimeout(() => ps.kill("SIGKILL"), 5_000);
    try {
      const [out] = await Promise.all([new Response(ps.stdout).text(), ps.exited]);
      return out.trim();
    } finally {
      clearTimeout(timer);
    }
  }
  /** Waits for stderr to match (the helper's AGETOR_DICTATION_TRACE phase lines name only a phase and its duration). */
  async waitStderr(pattern: RegExp, ms = 60_000): Promise<void> {
    const t0 = Date.now();
    while (!pattern.test(this.stderr)) {
      if (this.exitCode !== null) throw new Error(`the helper exited (${this.exitCode}) before stderr matched ${pattern}`);
      if (Date.now() - t0 > ms) throw new Error(`stderr never matched ${pattern}: ${JSON.stringify(this.stderr)}`);
      await sleep(20);
    }
  }
  endInput(): void {
    void this.proc.stdin.end();
  }

  async waitFor(predicate: (lines: Line[]) => boolean, what: string, ms = 30_000): Promise<void> {
    const t0 = Date.now();
    while (!predicate(this.lines)) {
      if (Date.now() - t0 > ms) throw new Error(`timed out after ${ms} ms waiting for ${what}; got ${JSON.stringify(this.lines)} stderr=${JSON.stringify(this.stderr)}`);
      if (this.exitCode !== null && !predicate(this.lines)) {
        await sleep(20); // output already read is delivered before the exit code is
        if (predicate(this.lines)) return;
        throw new Error(`the helper exited (${this.exitCode}) before ${what}; got ${JSON.stringify(this.lines)} stderr=${JSON.stringify(this.stderr)}`);
      }
      await sleep(10);
    }
  }
  /** The answer line carrying `id` (the first one, or the next after `after` lines when given). */
  async answer(id: unknown, ms = 30_000): Promise<Line> {
    await this.waitFor((l) => l.some((x) => x.id === id), `an answer for id ${JSON.stringify(id)}`, ms);
    return this.lines.find((x) => x.id === id)!;
  }
  answersFor(id: unknown): Line[] {
    return this.lines.filter((x) => x.id === id);
  }
  async exit(ms = 10_000): Promise<number> {
    const code = await Promise.race([this.proc.exited, sleep(ms).then(() => null)]);
    if (code === null) throw new Error(`the helper did not exit within ${ms} ms (stderr=${JSON.stringify(this.stderr)})`);
    return code;
  }
  kill(signal?: NodeJS.Signals | number): void {
    this.proc.kill(signal);
  }
  /** SIGKILL, then wait (bounded) until the process is gone, so a helper still hashing a huge file
   *  never competes with the next test's helper for the CPU. */
  async stop(): Promise<void> {
    this.proc.kill("SIGKILL");
    await Promise.race([this.proc.exited, sleep(10_000)]);
  }
}

const live = new Set<Helper>();
/** The one helper with a model loaded that the real-model tests share (loading takes seconds): it outlives each test. */
let sharedHelper: Helper | null = null;
afterEach(async () => {
  const stopping: Promise<void>[] = [];
  for (const h of live) {
    if (h === sharedHelper) continue;
    stopping.push(h.stop());
    live.delete(h);
  }
  await Promise.all(stopping);
});
afterAll(async () => {
  await Promise.all([...live].map((h) => h.stop()));
  live.clear();
});

const bytesOf = (i16: Int16Array) => new Uint8Array(i16.buffer, i16.byteOffset, i16.byteLength);
const silence = (seconds: number) => new Int16Array(Math.round(seconds * 16000));
/** Deterministic broadband noise at about a third of full scale. */
function noise(seconds: number): Int16Array {
  const out = new Int16Array(Math.round(seconds * 16000));
  let s = 0x2545f491;
  for (let i = 0; i < out.length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out[i] = ((s >>> 16) - 32768) / 3;
  }
  return out;
}
function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}
/** A small file standing in for a model: the helper's `verify` and `load` judge size and hash, whatever the bytes are. */
function fakeModel(dir: string, name = "model.bin", size = 300_000): { file: string; bytes: number; sha256: string } {
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) data[i] = (i * 31 + 7) & 255;
  const file = path.join(dir, name);
  writeFileSync(file, data);
  return { file, bytes: size, sha256: sha256File(file) };
}

// ------------------------------------------------------------------------------------ 1. the script's pure helpers

describe("build-dictation.ts: pure helpers", () => {
  test("the pins: whisper.cpp is fetched by a full commit, and the VAD model is hash-pinned", () => {
    expect(WHISPER_CPP_COMMIT).toMatch(/^[0-9a-f]{40}$/);
    expect(VAD_SHA256).toMatch(/^[0-9a-f]{64}$/);
    expect(VAD_BYTES).toBe(885098);
    expect(DEPLOYMENT_TARGET).toBe("14.0");
  });

  test("resolveCmake: an override must be a file; PATH is the fallback; nothing found is reported", () => {
    const dir = tempDir();
    const fake = path.join(dir, "cmake");
    writeFileSync(fake, "#!/bin/sh\n");
    expect(resolveCmake({ AGETOR_CMAKE_BIN: fake }, () => "/should/not/be/used")).toEqual({ bin: fake });
    expect(resolveCmake({ AGETOR_CMAKE_BIN: path.join(dir, "absent") }, () => "/usr/bin/cmake")).toEqual({ missing: `AGETOR_CMAKE_BIN=${path.join(dir, "absent")} is not a file` });
    expect(resolveCmake({ AGETOR_CMAKE_BIN: dir }, () => "/usr/bin/cmake")).toHaveProperty("missing"); // a directory is no cmake
    expect(resolveCmake({}, () => "/opt/homebrew/bin/cmake")).toEqual({ bin: "/opt/homebrew/bin/cmake" });
    expect(resolveCmake({ AGETOR_CMAKE_BIN: "  " }, () => "/opt/homebrew/bin/cmake")).toEqual({ bin: "/opt/homebrew/bin/cmake" });
    expect(resolveCmake({}, () => null)).toEqual({ missing: "cmake is not on PATH" });
  });

  test("a release build defines AGETOR_RELEASE_BUILD for the helper, so its test seam is compiled out; a dev build does not", () => {
    const base = { sourceDir: "/s", whisperDir: "/w", buildDir: "/b", prefixRoots: ["/a"] };
    expect(cmakeConfigureArgs({ ...base, release: true }).find((a) => a.startsWith("-DCMAKE_CXX_FLAGS="))).toContain("-DAGETOR_RELEASE_BUILD=1");
    expect(cmakeConfigureArgs(base).join(" ")).not.toContain("AGETOR_RELEASE_BUILD");
    expect(cmakeConfigureArgs({ ...base, release: false }).join(" ")).not.toContain("AGETOR_RELEASE_BUILD");
  });

  test("isReleaseBuild is true only for AGETOR_RELEASE_BUILD=1, and the release message names brew", () => {
    expect(isReleaseBuild({ AGETOR_RELEASE_BUILD: "1" })).toBe(true);
    for (const v of [undefined, "", "0", "true", "yes"]) expect(isReleaseBuild({ AGETOR_RELEASE_BUILD: v })).toBe(false);
    expect(MISSING_CMAKE_RELEASE_MESSAGE).toContain("brew install cmake");
  });

  test("cmake arguments: static, arm64, macOS 14, Metal embedded, nothing tuned to the build machine, no server or network client", () => {
    const args = cmakeConfigureArgs({ sourceDir: "/s", whisperDir: "/w", buildDir: "/b", prefixRoots: ["/a", "/a", "/c", ""] });
    for (const needed of [
      "-DBUILD_SHARED_LIBS=OFF",
      "-DCMAKE_OSX_ARCHITECTURES=arm64",
      "-DCMAKE_OSX_DEPLOYMENT_TARGET=14.0",
      "-DGGML_METAL=ON",
      "-DGGML_METAL_EMBED_LIBRARY=ON",
      "-DGGML_NATIVE=OFF",
      "-DWHISPER_BUILD_SERVER=OFF",
      "-DWHISPER_CURL=OFF",
      "-DGGML_BLAS=OFF",
    ]) expect(args).toContain(needed);
    const cxx = args.find((a) => a.startsWith("-DCMAKE_CXX_FLAGS="))!;
    expect(cxx).toBe("-DCMAKE_CXX_FLAGS=-ffile-prefix-map=/a=. -ffile-prefix-map=/c=.");
    expect(prefixMapFlags(["/x", "/x", "", "/y"])).toEqual(["-ffile-prefix-map=/x=.", "-ffile-prefix-map=/y=."]);
  });

  test("a path with a space or another shell character is quoted in the compile flags, and a plain path is left as it was (R-N7)", () => {
    expect(prefixMapFlags(["/srv/My Repo"])).toEqual(['"-ffile-prefix-map=/srv/My Repo=."']);
    expect(prefixMapFlags(["/a/b$c", '/a/"q"', "/a/it`s", "/a/back\\slash"])).toEqual([
      '"-ffile-prefix-map=/a/b\\$c=."',
      '"-ffile-prefix-map=/a/\\"q\\"=."',
      '"-ffile-prefix-map=/a/it\\`s=."',
      '"-ffile-prefix-map=/a/back\\\\slash=."',
    ]);
    const args = cmakeConfigureArgs({ sourceDir: "/s p", whisperDir: "/w p", buildDir: "/b p", prefixRoots: ["/r s", "/plain"] });
    // -S, -B and -DWHISPER_SRC are single argv entries: a space in them needs no quoting, and gets none
    expect(args).toContain("/s p");
    expect(args).toContain("/b p");
    expect(args).toContain("-DWHISPER_SRC=/w p");
    expect(args.find((a) => a.startsWith("-DCMAKE_C_FLAGS="))).toBe('-DCMAKE_C_FLAGS="-ffile-prefix-map=/r s=." -ffile-prefix-map=/plain=.');
  });

  test("the cmake cache of another checkout is stale; the cache of this one, or none at all, is not (R-N7)", () => {
    const cache = (home: string, dir: string) => `# comment\nCMAKE_HOME_DIRECTORY:INTERNAL=${home}\nCMAKE_CACHEFILE_DIR:INTERNAL=${dir}\nOTHER:STRING=x\n`;
    const here = { sourceDir: "/repo/native/dictation", buildDir: "/repo/.cache/dictation-build/build" };
    expect(cmakeCacheIsStale(cache(here.sourceDir, here.buildDir), here)).toBe(false);
    expect(cmakeCacheIsStale(cache("/old/native/dictation", here.buildDir), here)).toBe(true);
    expect(cmakeCacheIsStale(cache(here.sourceDir, "/old/.cache/dictation-build/build"), here)).toBe(true);
    // a cache that does not say where it came from cannot be trusted
    expect(cmakeCacheIsStale("OTHER:STRING=x\n", here)).toBe(true);
    expect(cmakeCacheIsStale("", here)).toBe(true);
    // the canonicalizer decides whether two spellings are the same place (/var against /private/var)
    const canon = (p: string) => p.replace(/^\/private/, "");
    expect(cmakeCacheIsStale(cache("/private/repo/native/dictation", "/private/repo/.cache/dictation-build/build"), here, canon)).toBe(false);
  });

  test("the build stamp changes with each input and ignores their order", () => {
    const base = { identity: "adhoc", sources: [{ name: "main.cpp", data: "a" }, { name: "CMakeLists.txt", data: "b" }], configArgs: ["-DX=1", "-DY=2"] };
    const stamp = buildStamp(base);
    expect(stamp).toContain(`whisper=${WHISPER_CPP_COMMIT}`);
    expect(stamp).toContain(`vad=${VAD_SHA256}`);
    expect(stamp).toContain("identity=adhoc");
    expect(buildStamp({ ...base, sources: [...base.sources].reverse() })).toBe(stamp);
    expect(buildStamp({ ...base, identity: "Developer ID Application: X (ABCDE12345)" })).not.toBe(stamp);
    expect(buildStamp({ ...base, sources: [{ name: "main.cpp", data: "changed" }, base.sources[1]!] })).not.toBe(stamp);
    expect(buildStamp({ ...base, configArgs: ["-DX=1", "-DY=3"] })).not.toBe(stamp);
    // a machine-specific path argument does not change what is built
    expect(buildStamp({ ...base, configArgs: [...base.configArgs, "-S", "-B/some/dir", "-DZ=/tmp/elsewhere"] })).toBe(stamp);
  });

  // R2-M2: the dev and the release helper are different binaries (the release one is compiled without the inference-failure seam), so the
  // stamp must tell them apart, and the same sources built in two checkouts at different paths are the same build, so it must not.
  const stampOf = (o: { root: string; cache?: string; out?: string; release: boolean; extraRoots?: string[]; identity?: string }): string => {
    const cache = o.cache ?? path.join(o.root, ".cache", "dictation-build");
    const out = o.out ?? path.join(o.root, "vendor", "dictation");
    const configArgs = cmakeConfigureArgs({
      sourceDir: path.join(o.root, "native", "dictation"),
      whisperDir: path.join(cache, "whisper.cpp"),
      buildDir: path.join(cache, "build"),
      prefixRoots: [o.root, cache, out, ...(o.extraRoots ?? [])],
      release: o.release,
    });
    return buildStamp({ identity: o.identity ?? "adhoc", sources: [{ name: "main.cpp", data: "same source" }], configArgs });
  };

  test("the build stamp differs between a dev and a release build of the same sources (R2-M2)", () => {
    const dev = stampOf({ root: "/work/a", release: false });
    const release = stampOf({ root: "/work/a", release: true });
    expect(dev).not.toBe(release);
    // the same holds when the checkout path needs quoting in the flags
    expect(stampOf({ root: "/work/my repo", release: false })).not.toBe(stampOf({ root: "/work/my repo", release: true }));
  });

  test("two checkouts of the same sources at different paths have the same stamp, dev and release (R2-M2)", () => {
    for (const release of [false, true]) {
      const a = stampOf({ root: "/work/a", release });
      expect(stampOf({ root: "/srv/builds/a-much-longer/checkout", release })).toBe(a);
      // a space in the path (quoted in the flag), and a real path that differs from the given one (one more prefix root)
      expect(stampOf({ root: "/work/my repo", release })).toBe(a);
      expect(stampOf({ root: "/tmp/x", extraRoots: ["/private/tmp/x"], release })).toBe(a);
      // the cache and out dirs live elsewhere
      expect(stampOf({ root: "/work/a", cache: "/elsewhere/cache", out: "/elsewhere/out", release })).toBe(a);
    }
  });

  test("stampConfigArgs keeps the release define and every non-path option, and drops only paths (R2-M2)", () => {
    const base = { sourceDir: "/s p", whisperDir: "/w p", buildDir: "/b p", prefixRoots: ["/r s", "/plain"] };
    const dev = stampConfigArgs(cmakeConfigureArgs(base));
    const rel = stampConfigArgs(cmakeConfigureArgs({ ...base, release: true }));
    expect(dev.length).toBeGreaterThan(10); // a non-empty list, so the checks below cannot pass on nothing
    expect(rel.join("\n")).toContain("-DAGETOR_RELEASE_BUILD=1");
    expect(dev.join("\n")).not.toContain("AGETOR_RELEASE_BUILD");
    expect(dev).toContain("-DGGML_METAL=ON");
    expect(rel.filter((a) => a.includes("/"))).toEqual([]);
    expect(rel.filter((a) => a.includes("ffile-prefix-map"))).toEqual([]);
    expect(rel).toContain("-DCMAKE_CXX_FLAGS=-DAGETOR_RELEASE_BUILD=1");
    expect(dev).toContain("-DCMAKE_CXX_FLAGS=");
  });

  test("the stamp still records the identity, so a release build under another identity rebuilds (R2-M2)", () => {
    expect(stampOf({ root: "/work/a", release: true, identity: "Developer ID Application: X (ABCDE12345)" })).not.toBe(stampOf({ root: "/work/a", release: true }));
  });

  test("findPathLeak names the first build or home path, and nonSystemLibraries and minimumOs read otool output", () => {
    const bytes = (s: string) => new TextEncoder().encode(s);
    expect(findPathLeak(bytes("clean binary"))).toBeNull();
    expect(findPathLeak(bytes(`x ${HOME_PREFIX}someone/src y`))).toBe(HOME_PREFIX);
    expect(findPathLeak(bytes("x /private/var/tmp y"))).toBe("/private/");
    expect(findPathLeak(bytes("x /opt/build/dir y"), ["/opt/build"])).toBe("/opt/build");
    expect(findPathLeak(bytes("x /opt/build/dir y"), [""])).toBeNull();
    const otoolL = "bin:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0)\n\t/System/Library/Frameworks/Metal.framework/Versions/A/Metal (x)\n\t/opt/homebrew/lib/libomp.dylib (y)\n";
    expect(nonSystemLibraries(otoolL)).toEqual(["/opt/homebrew/lib/libomp.dylib"]);
    expect(minimumOs("Load command 9\n      cmd LC_BUILD_VERSION\n  cmdsize 32\nplatform 1\n    minos 14.0\n      sdk 15.2\n")).toBe("14.0");
    expect(minimumOs("nothing here")).toBeNull();
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

// ---------------------------------------------------- 1a. the two R-N7 defects, through a real (tiny) cmake project

const cmakeLookup = resolveCmake(process.env);
const withCmake = isArm64Mac && "bin" in cmakeLookup ? test : test.skip;
if (!("bin" in cmakeLookup)) console.warn(`SKIPPED LOUDLY (TT1): ${cmakeLookup.missing}, so the cmake path-with-a-space and moved-checkout tests did not run.`);

describe("build-dictation.ts: a checkout path with a space, and a cmake cache from a moved checkout (R-N7)", () => {
  const cmakeBin = "bin" in cmakeLookup ? cmakeLookup.bin : "cmake";
  async function cmake(args: string[], cwd: string): Promise<{ code: number; out: string }> {
    const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: cwd, TMPDIR: cwd };
    const p = Bun.spawn([cmakeBin, ...args], { stdout: "pipe", stderr: "pipe", env, cwd }); // spawn-exempt(test): runs cmake on a throwaway project
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, out: out + err };
  }
  /** A one-file C project under `<root>/src p`, the stand-in for native/dictation. */
  function miniProject(root: string): string {
    const src = path.join(root, "src p");
    mkdirSync(src, { recursive: true });
    writeFileSync(path.join(src, "CMakeLists.txt"), "cmake_minimum_required(VERSION 3.15)\nproject(mini C)\nadd_executable(mini main.c)\n");
    writeFileSync(path.join(src, "main.c"), "int main(void) { return 0; }\n");
    return src;
  }

  withCmake("a build whose checkout path has a space compiles with the prefix-map flags the script passes", async () => {
    const root = path.join(tempDir(), "My Checkout");
    const src = miniProject(root);
    const buildDir = path.join(root, "cache dir", "build");
    const flags = prefixMapFlags([root, src]).join(" ");
    const configure = await cmake(["-S", src, "-B", buildDir, `-DCMAKE_C_FLAGS=${flags}`], root);
    expect(configure.out).toContain("Build files have been written to");
    expect(configure.code).toBe(0);
    const build = await cmake(["--build", buildDir], root);
    expect(build.out).not.toContain("error");
    expect(build.code).toBe(0);
    expect(existsSync(path.join(buildDir, "mini"))).toBe(true);
  }, LONG);

  withCmake("a cmake cache copied from another checkout is dropped, and configuring again works", async () => {
    const rootA = path.join(tempDir(), "checkout a");
    const srcA = miniProject(rootA);
    const buildA = path.join(rootA, "build");
    expect((await cmake(["-S", srcA, "-B", buildA], rootA)).code).toBe(0);

    // the checkout is moved (here: copied) to another place, build tree and all
    const rootB = path.join(tempDir(), "moved checkout");
    cpSync(rootA, rootB, { recursive: true });
    const srcB = path.join(rootB, "src p");
    const buildB = path.join(rootB, "build");

    // what the script used to do: configure on top of the old cache, and cmake refuses
    const before = await cmake(["-S", srcB, "-B", buildB], rootB);
    expect(before.code).not.toBe(0);
    expect(before.out).toContain("does not match the source");

    // what it does now
    expect(await dropStaleCmakeCache(buildB, srcB)).toBe(true);
    expect(existsSync(buildB)).toBe(false);
    const after = await cmake(["-S", srcB, "-B", buildB], rootB);
    expect(after.code).toBe(0);

    // a cache this checkout wrote is kept, so a second build is incremental
    expect(await dropStaleCmakeCache(buildB, srcB)).toBe(false);
    expect(existsSync(path.join(buildB, "CMakeCache.txt"))).toBe(true);
    // no cache at all: nothing to drop
    expect(await dropStaleCmakeCache(path.join(rootB, "never-configured"), srcB)).toBe(false);
  }, LONG);
});

// ------------------------------------------------------------------ 1b. the script's two exits when there is no cmake

describe("build-dictation.ts: no cmake", () => {
  async function runScript(extraEnv: Record<string, string>): Promise<{ code: number; out: string; err: string; outDir: string }> {
    const root = tempDir("agt-dictation-build-");
    const outDir = path.join(root, "out");
    const env: Record<string, string> = { PATH: "/usr/bin:/bin", HOME: root, TMPDIR: root, AGETOR_CMAKE_BIN: path.join(root, "no-such-cmake"), ...extraEnv };
    const p = Bun.spawn([process.execPath, path.join(REPO, "scripts/build-dictation.ts"), "--out", outDir, "--cache", path.join(root, "cache")], { stdout: "pipe", stderr: "pipe", env, cwd: root }); // spawn-exempt(test): runs a repo build script
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, out, err, outDir };
  }

  (isArm64Mac ? test : test.skip)("a release build without cmake fails and says `brew install cmake`", async () => {
    const r = await runScript({ AGETOR_RELEASE_BUILD: "1" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("brew install cmake");
    expect(existsSync(path.join(r.outDir, HELPER_NAME))).toBe(false);
  }, LONG);

  // R2-S14: new URL(import.meta.url).pathname is percent-encoded ("My Projects" becomes "My%20Projects"), so reading the script's own
  // source for the stamp failed with ENOENT in any checkout under a path with a space, before the no-cmake exit was reached.
  (isArm64Mac ? test : test.skip)("the script runs from a checkout whose path has a space (R2-S14)", async () => {
    const root = tempDir("agt-dictation-build-");
    const repo = path.join(root, "My Projects", "agetor checkout");
    mkdirSync(path.join(repo, "scripts"), { recursive: true });
    mkdirSync(path.join(repo, "native", "dictation"), { recursive: true });
    copyFileSync(path.join(REPO, "scripts", "build-dictation.ts"), path.join(repo, "scripts", "build-dictation.ts"));
    for (const f of ["main.cpp", "CMakeLists.txt", "LICENSES.txt"]) copyFileSync(path.join(REPO, "native", "dictation", f), path.join(repo, "native", "dictation", f));
    const outDir = path.join(root, "out");
    const env: Record<string, string> = { PATH: "/usr/bin:/bin", HOME: root, TMPDIR: root, AGETOR_CMAKE_BIN: path.join(root, "no-such-cmake") };
    const p = Bun.spawn([process.execPath, path.join(repo, "scripts", "build-dictation.ts"), "--out", outDir, "--cache", path.join(root, "cache")], { stdout: "pipe", stderr: "pipe", env, cwd: root }); // spawn-exempt(test): runs a copy of the repo build script
    const [, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    expect(err).not.toContain("ENOENT");
    expect(err).toContain("WARNING: AGETOR_CMAKE_BIN="); // it got as far as the no-cmake exit, so the stamp inputs were read
    expect(await p.exited).toBe(0);
  }, LONG);

  (isArm64Mac ? test : test.skip)("a local build without cmake warns, leaves an empty folder and exits 0", async () => {
    const r = await runScript({});
    expect(r.code).toBe(0);
    expect(r.err).toContain("WARNING");
    expect(r.err).toContain("brew install cmake");
    expect(statSync(r.outDir).isDirectory()).toBe(true);
    expect(readdirSync(r.outDir)).toEqual([]);
  }, LONG);
});

// --------------------------------------------------------------------------------- 2. the built helper, binary properties

describe("the built helper: binary properties", () => {
  const run = async (cmd: string[]): Promise<string> => {
    const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", env: { PATH: "/usr/bin:/bin" } }); // spawn-exempt(test): inspects the built helper
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    if ((await p.exited) !== 0) throw new Error(`${cmd.join(" ")} failed: ${err}`);
    return out + err;
  };

  real("arm64 only, macOS 14.0, system libraries only, and the signature verifies", async () => {
    expect((await run(["lipo", "-archs", HELPER])).trim()).toBe("arm64");
    expect(minimumOs(await run(["otool", "-l", HELPER]))).toBe("14.0");
    expect(nonSystemLibraries(await run(["otool", "-L", HELPER]))).toEqual([]);
    await run(["codesign", "--verify", "--strict", HELPER]);
  }, LONG);

  real("the Metal library is embedded, and no string in the binary is a build path or a model host", () => {
    const bytes = new Uint8Array(readFileSync(HELPER));
    const text = Buffer.from(bytes).toString("latin1");
    expect(text.includes("kernel_mul_mm")).toBe(true);
    // docs/plans/agetor-whisper.md 4.1: no string contains /Users/ or /private/ (the build checkout and home would identify the builder).
    // (Compared as lists, so a failure names the string and does not print the binary.)
    expect(["/Users/", "/private/"].filter((n) => text.includes(n))).toEqual([]);
    expect(findPathLeak(bytes, [homedir(), REPO])).toBeNull();
    // The helper opens no socket and fetches nothing: models come from the app, which owns the only download host.
    expect(["huggingface"].filter((n) => text.toLowerCase().includes(n))).toEqual([]);
  });

  real("the shipped folder holds the pinned VAD model, the licences and a stamp that names the pinned whisper.cpp commit", () => {
    expect(statSync(VAD).size).toBe(VAD_BYTES);
    expect(sha256File(VAD)).toBe(VAD_SHA256);
    expect(statSync(path.join(VENDOR, LICENSES_NAME)).size).toBeGreaterThan(0);
    const stamp = readFileSync(path.join(VENDOR, STAMP_NAME), "utf8");
    expect(stamp).toContain(`whisper=${WHISPER_CPP_COMMIT}`);
    expect(stamp).toContain(`vad=${VAD_SHA256}`);
  });
});

// ----------------------------------------------------------------------------------------- 2b. the protocol, no model

describe("the helper protocol (no model needed)", () => {
  real("without --vad it prints a usage line and exits 64", async () => {
    const h = new Helper([]);
    expect(await h.exit()).toBe(64);
    expect(h.stderr).toContain("usage");
    expect(h.lines).toEqual([]);
  }, LONG);

  real("an unknown command, or none, is answered bad-request and the helper stays up", async () => {
    const h = new Helper();
    await h.send({ id: 1, cmd: "frobnicate" });
    await h.send({ id: 2 });
    await h.send({ id: 3, cmd: 7 });
    await h.send({ id: 4, cmd: "cancel", target: 1 }); // a positive signal that the helper is still reading
    expect(await h.answer(1)).toEqual({ id: 1, error: "bad-request" });
    expect(await h.answer(2)).toEqual({ id: 2, error: "bad-request" });
    expect(await h.answer(3)).toEqual({ id: 3, error: "bad-request" });
    expect(await h.answer(4)).toEqual({ id: 4, ok: true, found: false });
    expect(h.exitCode).toBeNull();
    expect(h.junk).toEqual([]);
  }, LONG);

  real("a request line that is not a JSON object is answered with id null, and the helper exits 0 (the stream cannot be trusted)", async () => {
    for (const line of ["this is not json\n", "[1,2,3]\n", '{"id":1,\n']) {
      const h = new Helper();
      await h.raw(line);
      await h.waitFor((l) => l.length === 1, "the bad-request answer");
      expect(h.lines[0]).toEqual({ id: null, error: "bad-request" });
      expect(await h.exit()).toBe(0);
    }
  }, LONG);

  real("a request line past 256 KiB is refused and the helper exits 0", async () => {
    const h = new Helper();
    await h.raw(`{"id":1,"cmd":"verify","path":"${"a".repeat(300_000)}"}\n`);
    await h.waitFor((l) => l.length === 1, "the bad-request answer");
    expect(h.lines[0]).toEqual({ id: null, error: "bad-request" });
    expect(await h.exit()).toBe(0);
  }, LONG);

  real("an id that cannot be echoed (1e999, a fraction, a bool) answers as id null; a string id and an exact integer echo back", async () => {
    const h = new Helper();
    await h.raw('{"id":1e999,"cmd":"bogus"}\n');
    await h.raw('{"id":1.5,"cmd":"bogus"}\n');
    await h.raw('{"id":true,"cmd":"bogus"}\n');
    await h.raw('{"id":"req-é\\u00e9","cmd":"bogus"}\n');
    await h.raw('{"id":9007199254740992,"cmd":"bogus"}\n');
    await h.waitFor((l) => l.length === 5, "five answers");
    expect(h.lines).toEqual([
      { id: null, error: "bad-request" },
      { id: null, error: "bad-request" },
      { id: null, error: "bad-request" },
      { id: "req-éé", error: "bad-request" },
      { id: 9007199254740992, error: "bad-request" },
    ]);
    expect(h.exitCode).toBeNull();
  }, LONG);

  real("a detect or transcribe header with a bad `bytes` is bad-request, consumes no audio, and the next line is read as a request", async () => {
    const h = new Helper();
    const bad: unknown[] = [-1, 1.5, "10", null, true, 1e999, 9.1e15, [4]];
    for (const [i, bytes] of bad.entries()) await h.send({ id: `b${i}`, cmd: i % 2 ? "detect" : "transcribe", bytes });
    await h.send({ id: "missing", cmd: "detect" });
    await h.send({ id: "after", cmd: "cancel", target: "nothing" });
    for (const [i] of bad.entries()) expect(await h.answer(`b${i}`)).toEqual({ id: `b${i}`, error: "bad-request" });
    expect(await h.answer("missing")).toEqual({ id: "missing", error: "bad-request" });
    expect(await h.answer("after")).toEqual({ id: "after", ok: true, found: false });
    expect(h.junk).toEqual([]);
  }, LONG);

  real("an odd audio byte count is bad-request but its bytes are consumed, so the stream stays in step", async () => {
    const h = new Helper();
    await h.send({ id: "odd", cmd: "detect", bytes: 7 }, new Uint8Array(7));
    await h.send({ id: "next", cmd: "cancel", target: "odd" });
    expect(await h.answer("odd")).toEqual({ id: "odd", error: "bad-request" });
    expect(await h.answer("next")).toEqual({ id: "next", ok: true, found: false });
  }, LONG);

  real("more than 32 MiB of audio is too-long, drained rather than kept, and the stream stays in step", async () => {
    const h = new Helper();
    const size = 32 * 1024 * 1024 + 2;
    await h.send({ id: "big", cmd: "transcribe", bytes: size, language: "auto", words: [] });
    const chunk = new Uint8Array(1024 * 1024);
    for (let sent = 0; sent < size; sent += chunk.length) await h.raw(chunk.subarray(0, Math.min(chunk.length, size - sent)));
    await h.send({ id: "next", cmd: "cancel", target: "big" });
    expect(await h.answer("big", 60_000)).toEqual({ id: "big", error: "too-long" });
    expect(await h.answer("next")).toEqual({ id: "next", ok: true, found: false });
  }, LONG);

  real("a bad language, or words that are not strings, are bad-request (the audio is still consumed)", async () => {
    const h = new Helper();
    const pcm = new Uint8Array(1000);
    await h.audio("transcribe", "lang-bad", pcm, { language: "klingon", words: [] });
    await h.audio("transcribe", "lang-num", pcm, { language: 7, words: [] });
    await h.audio("transcribe", "words-num", pcm, { language: "auto", words: ["ok", 3] });
    await h.audio("transcribe", "words-obj", pcm, { language: "auto", words: { a: 1 } });
    await h.audio("transcribe", "words-many", pcm, { language: "auto", words: Array.from({ length: 1001 }, (_, i) => `w${i}`) });
    await h.send({ id: "end", cmd: "cancel", target: 1 });
    for (const id of ["lang-bad", "lang-num", "words-num", "words-obj", "words-many"]) expect(await h.answer(id)).toEqual({ id, error: "bad-request" });
    expect(await h.answer("end")).toEqual({ id: "end", ok: true, found: false });
  }, LONG);

  real("detect and transcribe with no model loaded answer model-missing (and a lone surrogate in `words` does not stop the helper)", async () => {
    const h = new Helper();
    const pcm = bytesOf(silence(1));
    await h.audio("detect", "d", pcm);
    await h.audio("transcribe", "t", pcm, { language: "en", words: ["Agetor", "lone\ud83dsurrogate", "emoji\ud83d"] });
    await h.audio("transcribe", "t2", pcm, { language: "auto", words: ["a\ud83d", "\ude00b"] });
    expect(await h.answer("d")).toEqual({ id: "d", error: "model-missing" });
    expect(await h.answer("t")).toEqual({ id: "t", error: "model-missing" });
    expect(await h.answer("t2")).toEqual({ id: "t2", error: "model-missing" });
    await h.send({ id: "alive", cmd: "cancel", target: "t" });
    expect(await h.answer("alive")).toEqual({ id: "alive", ok: true, found: false });
    expect(h.exitCode).toBeNull();
  }, LONG);

  real("cancel needs a string or number target; an unknown or unechoable one is found:false", async () => {
    const h = new Helper();
    await h.send({ id: "no-target", cmd: "cancel" });
    await h.send({ id: "obj-target", cmd: "cancel", target: { a: 1 } });
    await h.send({ id: "c1", cmd: "cancel", target: "never-sent" });
    await h.send({ id: "c2", cmd: "cancel", target: 12345 });
    await h.raw('{"id":"c3","cmd":"cancel","target":1e999}\n'); // an id the helper could never have echoed names nothing
    await h.send({ id: "null-target", cmd: "cancel", target: null });
    expect(await h.answer("no-target")).toEqual({ id: "no-target", error: "bad-request" });
    expect(await h.answer("obj-target")).toEqual({ id: "obj-target", error: "bad-request" });
    expect(await h.answer("c1")).toEqual({ id: "c1", ok: true, found: false });
    expect(await h.answer("c2")).toEqual({ id: "c2", ok: true, found: false });
    expect(await h.answer("c3")).toEqual({ id: "c3", ok: true, found: false });
    expect(await h.answer("null-target")).toEqual({ id: "null-target", error: "bad-request" });
  }, LONG);
});

// -------------------------------------------------------------------- 2c. model files: hash, size, symlink (no real model)

describe("the helper's model checks (any bytes will do: it judges size and hash first)", () => {
  real("verify: the right size and hash is ok (any case of hex), and nothing is loaded by it", async () => {
    const dir = tempDir();
    const m = fakeModel(dir);
    const h = new Helper();
    await h.send({ id: "v", cmd: "verify", path: m.file, bytes: m.bytes, sha256: m.sha256 });
    await h.send({ id: "V", cmd: "verify", path: m.file, bytes: m.bytes, sha256: m.sha256.toUpperCase() });
    expect(await h.answer("v")).toEqual({ id: "v", ok: true });
    expect(await h.answer("V")).toEqual({ id: "V", ok: true });
    await h.audio("detect", "d", bytesOf(silence(1)));
    expect(await h.answer("d")).toEqual({ id: "d", error: "model-missing" });
  }, LONG);

  real("verify: a wrong hash, a wrong size, a missing file, a directory and a relative path are each refused (nothing is trusted)", async () => {
    const dir = tempDir();
    const m = fakeModel(dir);
    const h = new Helper();
    // One at a time: the helper queues at most four requests and answers a fifth `busy`.
    const ask = async (id: string, body: Record<string, unknown>) => {
      await h.send({ id, cmd: "verify", ...body });
      return h.answer(id);
    };
    expect(await ask("hash", { path: m.file, bytes: m.bytes, sha256: "0".repeat(64) })).toEqual({ id: "hash", error: "model-mismatch" });
    expect(await ask("size-short", { path: m.file, bytes: m.bytes - 1, sha256: m.sha256 })).toEqual({ id: "size-short", error: "model-mismatch" });
    expect(await ask("size-long", { path: m.file, bytes: m.bytes + 1, sha256: m.sha256 })).toEqual({ id: "size-long", error: "model-mismatch" });
    expect(await ask("absent", { path: path.join(dir, "nope.bin"), bytes: m.bytes, sha256: m.sha256 })).toEqual({ id: "absent", error: "model-missing" });
    expect(await ask("dir", { path: dir, bytes: m.bytes, sha256: m.sha256 })).toEqual({ id: "dir", error: "model-missing" });
    expect(await ask("relative", { path: "model.bin", bytes: m.bytes, sha256: m.sha256 })).toEqual({ id: "relative", error: "model-missing" });
    expect(await ask("empty-path", { path: "", bytes: m.bytes, sha256: m.sha256 })).toEqual({ id: "empty-path", error: "model-missing" });
  }, LONG);

  real("verify and load: a symlink at the model path is refused even when its target is the right file", async () => {
    const dir = tempDir();
    const m = fakeModel(dir);
    const link = path.join(dir, "link.bin");
    symlinkSync(m.file, link);
    const h = new Helper();
    await h.send({ id: "control", cmd: "verify", path: m.file, bytes: m.bytes, sha256: m.sha256 });
    await h.send({ id: "v", cmd: "verify", path: link, bytes: m.bytes, sha256: m.sha256 });
    await h.send({ id: "l", cmd: "load", path: link, bytes: m.bytes, sha256: m.sha256 });
    expect(await h.answer("control")).toEqual({ id: "control", ok: true }); // the target itself is fine: only the link is refused
    expect(await h.answer("v")).toEqual({ id: "v", error: "model-missing" });
    expect(await h.answer("l")).toEqual({ id: "l", error: "model-missing" });
    await h.audio("detect", "d", bytesOf(silence(1)));
    expect(await h.answer("d")).toEqual({ id: "d", error: "model-missing" }); // nothing was loaded through the link
  }, LONG);

  real("a dangling symlink at the model path is model-missing", async () => {
    const dir = tempDir();
    const dangling = path.join(dir, "dangling.bin");
    symlinkSync(path.join(dir, "gone"), dangling);
    const h = new Helper();
    await h.send({ id: "x", cmd: "load", path: dangling, bytes: 10, sha256: "a".repeat(64) });
    expect(await h.answer("x")).toEqual({ id: "x", error: "model-missing" });
  }, LONG);

  real("load with a wrong hash answers model-mismatch and loads nothing", async () => {
    const dir = tempDir();
    const m = fakeModel(dir);
    const h = new Helper();
    await h.send({ id: "l", cmd: "load", path: m.file, bytes: m.bytes, sha256: "f".repeat(64) });
    expect(await h.answer("l")).toEqual({ id: "l", error: "model-mismatch" });
    await h.audio("transcribe", "t", bytesOf(silence(1)), { language: "auto", words: [] });
    expect(await h.answer("t")).toEqual({ id: "t", error: "model-missing" });
  }, LONG);

  real("verify and load: a malformed sha256, or zero or missing bytes, are bad-request", async () => {
    const dir = tempDir();
    const m = fakeModel(dir);
    const h = new Helper();
    const cases: Array<[string, Record<string, unknown>]> = [
      ["short-sha", { path: m.file, bytes: m.bytes, sha256: "abc" }],
      ["non-hex", { path: m.file, bytes: m.bytes, sha256: "z".repeat(64) }],
      ["zero-bytes", { path: m.file, bytes: 0, sha256: m.sha256 }],
      ["no-bytes", { path: m.file, sha256: m.sha256 }],
      ["no-path", { bytes: m.bytes, sha256: m.sha256 }],
      ["path-number", { path: 5, bytes: m.bytes, sha256: m.sha256 }],
    ];
    for (const [id, body] of cases) await h.send({ id, cmd: id.length % 2 ? "verify" : "load", ...body });
    for (const [id] of cases) expect(await h.answer(id)).toEqual({ id, error: "bad-request" });
  }, LONG);

  real("the helper writes no file and nothing about a request reaches stderr or stdout beyond the answer", async () => {
    const dir = tempDir();
    const m = fakeModel(dir);
    const secretWord = "Zebrafish-Quux-7731";
    const secretDir = path.join(dir, "secret-folder-4471");
    mkdirSync(secretDir);
    const h = new Helper();
    await h.send({ id: "a", cmd: "verify", path: path.join(secretDir, "x.bin"), bytes: 5, sha256: "1".repeat(64) });
    await h.send({ id: "b", cmd: "load", path: m.file, bytes: m.bytes, sha256: "2".repeat(64) });
    await h.audio("transcribe", "c", bytesOf(silence(1)), { language: "en", words: [secretWord] });
    await h.answer("a");
    await h.answer("b");
    await h.answer("c");
    h.endInput();
    expect(await h.exit()).toBe(0);
    expect(h.stderr).not.toContain(secretWord);
    expect(h.stderr).not.toContain("secret-folder-4471");
    expect(h.stderr).not.toContain(dir);
    expect(JSON.stringify(h.lines)).not.toContain(secretWord);
    expect(JSON.stringify(h.lines)).not.toContain("secret-folder-4471");
    expect(h.junk).toEqual([]);
    // Its working directory, HOME and TMPDIR were a folder it could have written into.
    expect(readdirSync(h.sandbox)).toEqual([]);
  }, LONG);
});

// ----------------------------------------------------------------------------- 2d. cancel and EOF (no model: a long verify)

describe("cancel, and closing stdin, while a request runs (a verify of a huge sparse file stands in for a decode)", () => {
  const GIB = 1024 * 1024 * 1024;
  /** An 8 GiB sparse file: hashing it takes seconds, and costs no disk. Its hash is never needed: the verify is cancelled first. */
  function hugeFile(dir: string): { file: string; bytes: number } {
    const file = path.join(dir, "huge.bin");
    const fd = openSync(file, "w");
    try {
      ftruncateSync(fd, 8 * GIB);
    } finally {
      closeSync(fd);
    }
    return { file, bytes: 8 * GIB };
  }

  real("cancelling a running request answers `cancelled` once, then found:true; the next request works with no restart", async () => {
    const dir = tempDir();
    const huge = hugeFile(dir);
    const small = fakeModel(dir, "small.bin");
    const h = new Helper();
    await h.send({ id: "long", cmd: "verify", path: huge.file, bytes: huge.bytes, sha256: "9".repeat(64) });
    await h.waitUntilBusy(); // hashing has started
    const t0 = Date.now();
    await h.send({ id: "stop", cmd: "cancel", target: "long" });
    expect(await h.answer("stop")).toEqual({ id: "stop", ok: true, found: true });
    expect(await h.answer("long")).toEqual({ id: "long", error: "cancelled" });
    expect(Date.now() - t0).toBeLessThan(5000);
    // The same process serves the next request.
    await h.send({ id: "next", cmd: "verify", path: small.file, bytes: small.bytes, sha256: small.sha256 });
    expect(await h.answer("next", 60_000)).toEqual({ id: "next", ok: true });
    expect(h.answersFor("long")).toHaveLength(1); // the worker stayed silent: one answer per request
    expect(h.exitCode).toBeNull();
  }, LONG);

  real("cancelling a request that is still queued answers it `cancelled`, and it never runs; cancelling twice is found:false", async () => {
    const dir = tempDir();
    const huge = hugeFile(dir);
    const small = fakeModel(dir, "small.bin");
    const h = new Helper();
    await h.send({ id: "blocker", cmd: "verify", path: huge.file, bytes: huge.bytes, sha256: "9".repeat(64) });
    await h.waitUntilBusy();
    await h.send({ id: "queued", cmd: "verify", path: small.file, bytes: small.bytes, sha256: small.sha256 });
    await h.send({ id: "c1", cmd: "cancel", target: "queued" });
    expect(await h.answer("c1")).toEqual({ id: "c1", ok: true, found: true });
    expect(await h.answer("queued")).toEqual({ id: "queued", error: "cancelled" });
    await h.send({ id: "c2", cmd: "cancel", target: "queued" });
    expect(await h.answer("c2")).toEqual({ id: "c2", ok: true, found: false });
    await h.send({ id: "c3", cmd: "cancel", target: "blocker" });
    expect(await h.answer("c3")).toEqual({ id: "c3", ok: true, found: true });
    expect(await h.answer("blocker")).toEqual({ id: "blocker", error: "cancelled" });
    await h.send({ id: "last", cmd: "verify", path: small.file, bytes: small.bytes, sha256: small.sha256 });
    expect(await h.answer("last", 60_000)).toEqual({ id: "last", ok: true });
    expect(h.answersFor("queued")).toHaveLength(1); // answered `cancelled` by the reader, never run by the worker
  }, LONG);

  real("a full queue answers `busy` (one running, four waiting)", async () => {
    const dir = tempDir();
    const huge = hugeFile(dir);
    const h = new Helper();
    await h.send({ id: "r0", cmd: "verify", path: huge.file, bytes: huge.bytes, sha256: "9".repeat(64) });
    await h.waitUntilBusy();
    for (let i = 1; i <= 5; i++) await h.send({ id: `r${i}`, cmd: "verify", path: huge.file, bytes: huge.bytes, sha256: "8".repeat(64) });
    expect(await h.answer("r5")).toEqual({ id: "r5", error: "busy" });
    for (let i = 1; i <= 4; i++) expect(h.answersFor(`r${i}`)).toEqual([]); // queued, not answered, not refused
  }, LONG);

  real("closing stdin exits 0 at once when idle", async () => {
    const h = new Helper();
    await h.send({ id: "alive", cmd: "cancel", target: "x" });
    await h.answer("alive");
    h.endInput();
    expect(await h.exit(10_000)).toBe(0);
    expect(h.stderr).toBe("");
  }, LONG);

  real("closing stdin mid-request exits 0 within a bound, without an abort message", async () => {
    const dir = tempDir();
    const huge = hugeFile(dir);
    const h = new Helper();
    await h.send({ id: "long", cmd: "verify", path: huge.file, bytes: huge.bytes, sha256: "9".repeat(64) });
    await h.waitUntilBusy();
    h.endInput();
    expect(await h.exit(15_000)).toBe(0);
    expect(h.stderr).not.toMatch(/abort|assert|terminat|fatal/i);
    expect(h.answersFor("long").every((l) => l.error === "cancelled")).toBe(true);
  }, LONG);

  real("SIGTERM is a clean exit 0 too", async () => {
    const h = new Helper();
    await h.send({ id: "alive", cmd: "cancel", target: "x" });
    await h.answer("alive");
    h.kill("SIGTERM");
    expect(await h.exit(10_000)).toBe(0);
  }, LONG);
});

// ----------------------------------------------------------------------------------- 3. the real-model half

describe("with a real model (AGETOR_DICTATION_TEST_MODEL)", () => {
  let model: { file: string; bytes: number; sha256: string } | null = null;
  let seq = 0;
  const next = () => `m${seq++}`;
  const pcmOf = (name: string): Int16Array => {
    const buf = readFileSync(path.join(CLIPS!, `${name}.pcm`));
    return new Int16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + (buf.byteLength & ~1)));
  };
  async function loaded(extraEnv: Record<string, string> = {}): Promise<Helper> {
    const h = new Helper(["--vad", VAD], extraEnv);
    const id = `load-${seq++}`;
    await h.send({ id, cmd: "load", path: model!.file, bytes: model!.bytes, sha256: model!.sha256 });
    expect(await h.answer(id, 90_000)).toEqual({ id, ok: true });
    return h;
  }
  beforeAll(async () => {
    if (!hasModel) return;
    model = { file: MODEL!, bytes: statSync(MODEL!).size, sha256: sha256File(MODEL!) };
    sharedHelper = await loaded({ AGETOR_DICTATION_TRACE: "1" });
  }, LONG);
  /** The shared helper, or a fresh loaded one when a test discarded it. */
  async function helper(): Promise<Helper> {
    if (sharedHelper && sharedHelper.exitCode === null) return sharedHelper;
    sharedHelper = await loaded({ AGETOR_DICTATION_TRACE: "1" });
    return sharedHelper;
  }

  withModel("load, then load again: a second load starts from nothing and still answers ok", async () => {
    const h = await helper();
    await h.send({ id: "again", cmd: "load", path: model!.file, bytes: model!.bytes, sha256: model!.sha256 });
    expect(await h.answer("again", 90_000)).toEqual({ id: "again", ok: true });
  }, LONG);

  withModel("5 s of silence, and of noise: noSpeech, an empty text, and no language", async () => {
    const h = await helper();
    const a = next();
    await h.audio("transcribe", a, silence(5), { language: "auto", words: [] });
    expect(await h.answer(a, 90_000)).toEqual({ id: a, ok: true, text: "", language: null, noSpeech: true });
    const b = next();
    await h.audio("transcribe", b, noise(5), { language: "auto", words: [] });
    const nb = await h.answer(b, 90_000);
    expect(nb.ok).toBe(true);
    expect(nb.noSpeech).toBe(true);
    expect(nb.text).toBe("");
    const c = next();
    await h.audio("detect", c, silence(5));
    expect(await h.answer(c, 90_000)).toEqual({ id: c, ok: true, language: null });
    const d = next();
    await h.audio("detect", d, noise(5));
    expect(await h.answer(d, 90_000)).toEqual({ id: d, ok: true, language: null });
  }, LONG);

  withModel("a language this model has no token for, and an unknown one, are refused before any decode", async () => {
    const h = await helper();
    const id = next();
    await h.audio("transcribe", id, silence(1), { language: "zz", words: [] });
    expect(await h.answer(id)).toEqual({ id, error: "bad-request" });
  }, LONG);

  withClips("detect names the language of the English, Portuguese and Chinese clips, and answers null for under 3 s of speech", async () => {
    const h = await helper();
    for (const code of ["en", "pt", "zh"]) {
      const id = next();
      await h.audio("detect", id, pcmOf(code));
      expect(await h.answer(id, 90_000)).toEqual({ id, ok: true, language: code });
    }
    const id = next();
    await h.audio("detect", id, pcmOf("short"));
    expect(await h.answer(id, 90_000)).toEqual({ id, ok: true, language: null });
  }, LONG);

  withClips("transcribe, language auto: the clip's language comes back with text, and a hint skips detection", async () => {
    const h = await helper();
    for (const code of ["en", "pt", "zh"]) {
      const auto = next();
      await h.audio("transcribe", auto, pcmOf(code), { language: "auto", words: [] });
      const a = await h.answer(auto, 120_000);
      expect(a.ok).toBe(true);
      expect(a.noSpeech).toBe(false);
      expect(a.language).toBe(code);
      expect(String(a.text).trim().length).toBeGreaterThan(5);
      const hinted = next();
      await h.audio("transcribe", hinted, pcmOf(code), { language: code, words: [] });
      const b = await h.answer(hinted, 120_000);
      expect(b.language).toBe(code);
      expect(b.noSpeech).toBe(false);
    }
  }, LONG);

  withClips("a full word list does not leak into the text of a short clip", async () => {
    const h = await helper();
    // Distinctive words the clip does not say; whisper must not copy its prompt into the transcript.
    const words = Array.from({ length: 1000 }, (_, i) => `Qzvxrlon${i}`);
    const id = next();
    await h.audio("transcribe", id, pcmOf("short"), { language: "auto", words });
    const r = await h.answer(id, 120_000);
    expect(r.ok).toBe(true);
    expect(String(r.text)).not.toMatch(/Qzvxrlon/i);
    // The same clip with no words says the same thing in the same language.
    const plain = next();
    await h.audio("transcribe", plain, pcmOf("short"), { language: "auto", words: [] });
    const p = await h.answer(plain, 120_000);
    expect(p.language).toBe(r.language);
    expect(String(p.text).trim().length).toBeGreaterThan(0);
  }, LONG);

  withClips("cancel during a decode answers at once and the next request works without a reload", async () => {
    const h = await helper();
    // Two minutes of speech: the decode outlasts the sleep below.
    const clip = pcmOf("en");
    const long = new Int16Array(clip.length * 10);
    for (let i = 0; i < 10; i++) long.set(clip, i * clip.length);
    const id = next();
    h.stderr = "";
    await h.audio("transcribe", id, long, { language: "en", words: [] });
    await h.waitStderr(/trace vad /); // the speech detector is done, so the decode is what runs now
    expect(h.answersFor(id)).toEqual([]);
    const stop = next();
    const t0 = Date.now();
    await h.send({ id: stop, cmd: "cancel", target: id });
    expect(await h.answer(id, 5000)).toEqual({ id, error: "cancelled" });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(await h.answer(stop)).toEqual({ id: stop, ok: true, found: true });
    // No reload: this request answers from the model the cancelled one used.
    const again = next();
    await h.audio("transcribe", again, pcmOf("short"), { language: "auto", words: [] });
    const r = await h.answer(again, 120_000);
    expect(r.ok).toBe(true);
    expect(r.noSpeech).toBe(false);
    expect(h.answersFor(id)).toHaveLength(1);
  }, LONG);

  withClips("closing stdin mid-decode exits 0 within a bound, with no abort message", async () => {
    const h = await loaded({ AGETOR_DICTATION_TRACE: "1" });
    const clip = pcmOf("en");
    const long = new Int16Array(clip.length * 10);
    for (let i = 0; i < 10; i++) long.set(clip, i * clip.length);
    h.stderr = "";
    await h.audio("transcribe", "d", long, { language: "en", words: [] });
    await h.waitStderr(/trace vad /);
    expect(h.answersFor("d")).toEqual([]);
    h.endInput();
    expect(await h.exit(10_000)).toBe(0);
    expect(h.stderr).not.toMatch(/abort|assert|terminat|fatal|GGML_ASSERT/i);
  }, LONG);

  withModel("a model of the right size and hash that is not a whisper model is refused as internal, then the helper exits, and a fresh one loads and works (R5-N8)", async () => {
    const dir = tempDir();
    const m = fakeModel(dir);
    const h = await helper();
    await h.send({ id: "junk-model", cmd: "load", path: m.file, bytes: m.bytes, sha256: m.sha256 });
    expect(await h.answer("junk-model", 60_000)).toEqual({ id: "junk-model", error: "internal" });
    // whisper.cpp gave up on the file and left buffers nothing can free, so the helper ends itself (main.cpp `answer_and_exit`).
    expect(await h.exit(10_000)).toBe(1);
    const fresh = await helper();
    expect(fresh).not.toBe(h);
    await fresh.audio("transcribe", "after", silence(1), { language: "auto", words: [] });
    expect(await fresh.answer("after", 90_000)).toEqual({ id: "after", ok: true, text: "", language: null, noSpeech: true });
  }, LONG);
});
