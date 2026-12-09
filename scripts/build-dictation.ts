#!/usr/bin/env bun
// Builds vendor/dictation/: the speech-to-text helper `agetor-dictation` (source: native/dictation/main.cpp, linked statically to
// whisper.cpp) and the Silero voice-activity model it needs, plus the licences for both. The packaged .app ships the folder under
// Contents/Resources/app/bin (see electrobun.config.ts build.copy) and src/bun/dictation/helper.ts spawns the binary.
// Design and the helper's protocol: docs/plans/agetor-whisper.md section 3.11.
//
//   bun scripts/build-dictation.ts [--out <dir>] [--cache <dir>]
//
//   --out <dir>    where the helper lands (default vendor/dictation). Tests build into a temp dir.
//   --cache <dir>  the whisper.cpp checkout and the cmake build tree (default .cache/dictation-build, gitignored, never shipped).
//                  It is deliberately NOT under vendor/: scripts/verify-vendor-signing.ts treats every Mach-O it finds under
//                  vendor/ as a code object that must be signed, and a build tree holds hundreds of unsigned object files.
//
// Environment (same conventions as scripts/build-disclaim.ts):
//   ELECTROBUN_DEVELOPER_ID   sign with this Developer ID, hardened runtime and a secure timestamp. Unset: ad-hoc.
//   AGETOR_RELEASE_BUILD=1    a release build (set by the build* scripts): a missing cmake fails the build.
//   AGETOR_CMAKE_BIN          the cmake to use. Default: `cmake` from PATH.
//
// A matching stamp and a helper that still verifies are enough to skip: cmake and the checkout are needed only to build.
// No cmake and a build is needed, local: warns, leaves the out dir as it is (empty on a first run, so `bun run dev` and
// electrobun's copy step still work) and exits 0.
// No cmake and a build is needed, release: fails with `brew install cmake`.
//
// What it does, in order: fetch whisper.cpp at the pinned commit (and check HEAD against the pin), build it and the helper for
// arm64 with Metal embedded and a macOS 14.0 deployment target, copy the Silero VAD model out of the same checkout and check
// its hash, strip, sign, and then verify the result (arm64, minos 14.0, only system libraries, Metal library embedded, no build
// path in the binary). The stamp (vendor/dictation/.build-stamp) records the signing identity, the whisper.cpp commit and a hash
// of everything that shapes the binary, so a second run with nothing changed does nothing, and a changed main.cpp, a new
// whisper.cpp pin or a different identity rebuilds.
//
// SIGNING IS LOAD-BEARING, exactly as for build-disclaim.ts: electrobun never signs anything under Contents/Resources/app/bin,
// so the signature applied here is the one that ships, and notarization needs the Developer ID, hardened runtime and timestamp.
// The helper needs no entitlements: it never touches the microphone (the app records), and Metal compiles its shaders at run
// time without one.

import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { copyFile, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const SRC_DIR = path.join(REPO_ROOT, "native", "dictation");

/** whisper.cpp v1.9.6. The build fetches this commit, and checks that HEAD is exactly it. */
export const WHISPER_CPP_COMMIT = "96ec4d9823e9d0211944172da35f9f29134af990";
export const WHISPER_CPP_REPO = "https://github.com/ggml-org/whisper.cpp";

/** Silero VAD v6.2.0 in ggml form, as shipped in the whisper.cpp tree at the pinned commit. */
export const VAD_SOURCE_PATH = "models/for-tests-silero-v6.2.0-ggml.bin";
export const VAD_SHA256 = "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987";
export const VAD_BYTES = 885098;

export const HELPER_NAME = "agetor-dictation";
export const VAD_NAME = "silero-vad.bin";
export const LICENSES_NAME = "LICENSES.txt";
export const STAMP_NAME = ".build-stamp";
export const DEPLOYMENT_TARGET = "14.0";

const DEFAULT_OUT_DIR = path.join(REPO_ROOT, "vendor", "dictation");
const DEFAULT_CACHE_DIR = path.join(REPO_ROOT, ".cache", "dictation-build");

const TAG = "[build-dictation]";

function fail(msg: string): never {
  console.error(`${TAG} ${msg}`);
  process.exit(1);
}

// ----------------------------------------------------------------------------------------------------------- pure helpers

export type CmakeLookup = { bin: string } | { missing: string };

/** The cmake to use: AGETOR_CMAKE_BIN if set (it must be an executable file), else `cmake` on PATH. */
export function resolveCmake(env: Record<string, string | undefined>, which: (name: string) => string | null = (n) => Bun.which(n)): CmakeLookup {
  const override = env.AGETOR_CMAKE_BIN?.trim();
  if (override) {
    if (!existsSync(override) || !statSync(override).isFile()) return { missing: `AGETOR_CMAKE_BIN=${override} is not a file` };
    return { bin: override };
  }
  const found = which("cmake");
  return found ? { bin: found } : { missing: "cmake is not on PATH" };
}

/** A release build is the one the build* scripts mark with AGETOR_RELEASE_BUILD=1. */
export function isReleaseBuild(env: Record<string, string | undefined>): boolean {
  return env.AGETOR_RELEASE_BUILD === "1";
}

export const MISSING_CMAKE_RELEASE_MESSAGE = "cmake is required for a release build and was not found. Install it with `brew install cmake` (or point AGETOR_CMAKE_BIN at one).";

/**
 * One compile flag as CMAKE_C_FLAGS / CMAKE_CXX_FLAGS must hold it. Those variables are a single string that the generated build
 * files hand to the shell, so a flag with a space in it (a checkout under `~/My Projects`) splits into two words unless it is quoted.
 * A flag made only of safe characters is left exactly as it is.
 */
export function quoteCompileFlag(flag: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(flag)) return flag;
  return `"${flag.replace(/[\\"$`]/g, "\\$&")}"`;
}

/** Every `-ffile-prefix-map` so no build path reaches the binary through __FILE__ (ggml's assertions use it). */
export function prefixMapFlags(roots: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    if (!root || seen.has(root)) continue;
    seen.add(root);
    out.push(quoteCompileFlag(`-ffile-prefix-map=${root}=.`));
  }
  return out;
}

/** The cmake configure arguments. Static, arm64, Metal embedded, no OpenMP or BLAS from outside the system, no examples. */
export function cmakeConfigureArgs(o: { sourceDir: string; whisperDir: string; buildDir: string; prefixRoots: string[]; release?: boolean }): string[] {
  const maps = prefixMapFlags(o.prefixRoots).join(" ");
  // A release helper is compiled with AGETOR_RELEASE_BUILD, which removes the inference-failure test seam from main.cpp altogether.
  const cxx = o.release ? `${maps} -DAGETOR_RELEASE_BUILD=1` : maps;
  return [
    "-S", o.sourceDir,
    "-B", o.buildDir,
    "-DCMAKE_BUILD_TYPE=Release",
    `-DWHISPER_SRC=${o.whisperDir}`,
    "-DCMAKE_OSX_ARCHITECTURES=arm64",
    `-DCMAKE_OSX_DEPLOYMENT_TARGET=${DEPLOYMENT_TARGET}`,
    "-DBUILD_SHARED_LIBS=OFF",
    // Not tuned to the build machine: the binary must run on an M1 even when it was built on an M4.
    "-DGGML_NATIVE=OFF",
    "-DGGML_METAL=ON",
    "-DGGML_METAL_EMBED_LIBRARY=ON",
    "-DGGML_ACCELERATE=ON",
    "-DGGML_BLAS=OFF",
    "-DGGML_OPENMP=OFF",
    "-DGGML_LLAMAFILE=OFF",
    "-DGGML_CCACHE=OFF",
    "-DGGML_BUILD_TESTS=OFF",
    "-DGGML_BUILD_EXAMPLES=OFF",
    "-DWHISPER_BUILD_TESTS=OFF",
    "-DWHISPER_BUILD_EXAMPLES=OFF",
    "-DWHISPER_BUILD_SERVER=OFF",
    "-DWHISPER_CURL=OFF",
    "-DWHISPER_SDL2=OFF",
    "-DWHISPER_COREML=OFF",
    `-DCMAKE_C_FLAGS=${maps}`,
    `-DCMAKE_CXX_FLAGS=${cxx}`,
  ];
}

/**
 * What a cmake cache records about where it was made: CMAKE_HOME_DIRECTORY (the source dir) and CMAKE_CACHEFILE_DIR (the build
 * dir). cmake refuses to configure over a cache whose two differ from the ones it is given ("does not match the source ... used to
 * generate cache"), which is what a checkout that was moved or copied leaves behind. Absent or unreadable: the cache is not trusted.
 * `canon` maps both sides to one spelling (the caller passes realpath, so /var and /private/var are the same place).
 */
export function cmakeCacheIsStale(cacheText: string, expected: { sourceDir: string; buildDir: string }, canon: (p: string) => string = (p) => p): boolean {
  const value = (key: string): string | null => {
    const m = new RegExp(`^${key}:[A-Z]+=(.*)$`, "m").exec(cacheText);
    return m ? (m[1] as string).trim() : null;
  };
  const home = value("CMAKE_HOME_DIRECTORY");
  const dir = value("CMAKE_CACHEFILE_DIR");
  if (home === null || dir === null) return true;
  return canon(home) !== canon(expected.sourceDir) || canon(dir) !== canon(expected.buildDir);
}

/**
 * Removes the cmake build tree when its cache was written for another checkout, and says whether it did. No cache: nothing to
 * remove. The tree is the one under the build cache dir, never the whisper.cpp checkout beside it.
 */
export async function dropStaleCmakeCache(buildDir: string, sourceDir: string): Promise<boolean> {
  const cacheFile = path.join(buildDir, "CMakeCache.txt");
  if (!existsSync(cacheFile)) return false;
  let text = "";
  try {
    text = await readFile(cacheFile, "utf8");
  } catch {
    // unreadable: cmakeCacheIsStale treats the empty text as an untrusted cache
  }
  // Real paths on both sides. The cached ones may name a place that no longer exists; realpathOrSelf then keeps them as written.
  const paths = [sourceDir, buildDir];
  for (const key of ["CMAKE_HOME_DIRECTORY", "CMAKE_CACHEFILE_DIR"]) {
    const m = new RegExp(`^${key}:[A-Z]+=(.*)$`, "m").exec(text);
    if (m) paths.push((m[1] as string).trim());
  }
  const real = new Map<string, string>();
  for (const p of paths) real.set(p, await realpathOrSelf(p));
  if (!cmakeCacheIsStale(text, { sourceDir, buildDir }, (p) => real.get(p) ?? p)) return false;
  await rm(buildDir, { recursive: true, force: true });
  return true;
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * The configure arguments as the stamp sees them: everything that shapes the binary, and nothing that only says where the checkout is,
 * so the same sources built in two places have the same stamp. It drops the source and build dirs (`-S`, `-B` and their values) and the
 * `-ffile-prefix-map` compile flags (their values are paths), and every `-DNAME=/abs/path`. It
 * never drops a whole argument for holding a `/`: `-DCMAKE_CXX_FLAGS` carries the prefix maps and the release define in one string, and
 * the define must reach the stamp, or a release build reuses a dev helper that still holds the test seam.
 */
export function stampConfigArgs(configArgs: string[]): string[] {
  const prefixMap = /"-ffile-prefix-map=(?:[^"\\]|\\.)*"|-ffile-prefix-map=\S+/g;
  const out: string[] = [];
  for (const a of configArgs) {
    if (a === "-S" || a === "-B" || a.startsWith("-S") || a.startsWith("-B") || a.startsWith("/")) continue;
    const m = /^(-D[^=]+)=([\s\S]*)$/.exec(a);
    if (!m) {
      out.push(a);
      continue;
    }
    const value = (m[2] as string).replace(prefixMap, " ").replace(/\s+/g, " ").trim();
    if (!value.startsWith("/")) out.push(`${m[1]}=${value}`);
  }
  return out;
}

/**
 * What the stamp records. The signing identity, the whisper.cpp commit, and a hash over every input that shapes the binary: the
 * helper source, its CMakeLists, the licence text that ships beside it, and the build configuration itself.
 */
export function buildStamp(o: { identity: string; sources: { name: string; data: Uint8Array | string }[]; configArgs: string[] }): string {
  const h = createHash("sha256");
  for (const s of [...o.sources].sort((a, b) => a.name.localeCompare(b.name))) {
    h.update(`${s.name}\0`);
    h.update(typeof s.data === "string" ? s.data : Buffer.from(s.data));
    h.update("\0");
  }
  h.update(JSON.stringify(stampConfigArgs(o.configArgs)));
  return [`identity=${o.identity}`, `whisper=${WHISPER_CPP_COMMIT}`, `vad=${VAD_SHA256}`, `inputs=${h.digest("hex")}`].join("\n") + "\n";
}

/** The first forbidden string found in a binary, or null. Build and home paths must never ship (they identify the builder). */
export function findPathLeak(binary: Uint8Array, extra: string[] = []): string | null {
  const buf = Buffer.from(binary.buffer, binary.byteOffset, binary.byteLength);
  for (const needle of ["/Users/", "/private/", ...extra]) {
    if (needle && buf.includes(needle)) return needle;
  }
  return null;
}

/** The dylibs a binary links, from `otool -L` output, that are not system libraries. */
export function nonSystemLibraries(otoolL: string): string[] {
  const libs = otoolL.split("\n").slice(1).map((l) => l.trim().split(" (")[0]).filter(Boolean) as string[];
  return libs.filter((l) => !(l.startsWith("/usr/lib/") || l.startsWith("/System/Library/")));
}

/** The minimum macOS version in `otool -l` output (LC_BUILD_VERSION `minos`), or null. */
export function minimumOs(otoolLoadCommands: string): string | null {
  const m = /cmd LC_BUILD_VERSION[\s\S]*?\bminos\s+(\S+)/.exec(otoolLoadCommands);
  return m ? (m[1] as string) : null;
}

// --------------------------------------------------------------------------------------------------------------- process

async function run(cmd: string[], opts: { silent?: boolean } = {}): Promise<string> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  if (code !== 0) {
    if (!opts.silent) console.error(err.trim() || out.trim());
    throw new Error(`command failed (${code}): ${cmd[0]} ${cmd.slice(1, 3).join(" ")}`);
  }
  return out.trim();
}

/** Streams a long command's output so a build does not look hung. */
async function runLogged(cmd: string[]): Promise<void> {
  const p = Bun.spawn(cmd, { stdout: "inherit", stderr: "inherit" });
  const code = await p.exited;
  if (code !== 0) throw new Error(`command failed (${code}): ${cmd[0]} ${cmd.slice(1, 3).join(" ")}`);
}

// ---------------------------------------------------------------------------------------------------------------- fetch

/** The whisper.cpp checkout at the pinned commit under `cacheDir`, fetched by commit when absent or not exactly the pin. */
async function ensureWhisperCpp(cacheDir: string): Promise<string> {
  const dir = path.join(cacheDir, "whisper.cpp");
  if (existsSync(path.join(dir, ".git"))) {
    try {
      const head = await run(["git", "-C", dir, "rev-parse", "HEAD"], { silent: true });
      const dirty = await run(["git", "-C", dir, "status", "--porcelain", "--untracked-files=no"], { silent: true });
      if (head === WHISPER_CPP_COMMIT && dirty === "") return dir;
    } catch {
      // a broken checkout is fetched again
    }
  }
  const tmp = `${dir}.fetching`;
  await rm(tmp, { recursive: true, force: true });
  await rm(dir, { recursive: true, force: true });
  await mkdir(tmp, { recursive: true });
  console.log(`${TAG} fetching whisper.cpp ${WHISPER_CPP_COMMIT.slice(0, 8)} (v1.9.6)`);
  await run(["git", "init", "-q", tmp]);
  await run(["git", "-C", tmp, "fetch", "-q", "--depth", "1", WHISPER_CPP_REPO, WHISPER_CPP_COMMIT]);
  await run(["git", "-c", "advice.detachedHead=false", "-C", tmp, "checkout", "-q", "FETCH_HEAD"]);
  const head = await run(["git", "-C", tmp, "rev-parse", "HEAD"]);
  if (head !== WHISPER_CPP_COMMIT) {
    await rm(tmp, { recursive: true, force: true });
    fail(`fetched whisper.cpp HEAD is ${head}, expected ${WHISPER_CPP_COMMIT}`);
  }
  await rename(tmp, dir);
  return dir;
}

// ----------------------------------------------------------------------------------------------------------------- main

function argValue(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  if (i < 0) return null;
  const v = process.argv[i + 1];
  if (!v || v.startsWith("--")) fail(`${flag} needs a value`);
  return path.resolve(v);
}

async function realpathOrSelf(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return p;
  }
}

async function verifyBinary(exe: string, extraLeaks: string[]): Promise<void> {
  const arch = (await run(["lipo", "-archs", exe])).trim();
  if (arch !== "arm64") fail(`built binary is '${arch}', expected arm64 (no Rosetta / x86_64 allowed)`);

  const libs = nonSystemLibraries(await run(["otool", "-L", exe]));
  if (libs.length > 0) fail(`the helper links non-system libraries: ${libs.join(", ")}`);

  const minos = minimumOs(await run(["otool", "-l", exe]));
  if (minos !== DEPLOYMENT_TARGET) fail(`minimum macOS is ${minos ?? "unknown"}, expected ${DEPLOYMENT_TARGET}`);

  const bytes = new Uint8Array(await readFile(exe));
  const leak = findPathLeak(bytes, extraLeaks);
  if (leak) fail(`the helper contains the string '${leak}': a build path would ship in it`);
  if (!Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).includes("kernel_mul_mm")) fail("the Metal library is not embedded in the helper");
}

async function main() {
  const outDir = argValue("--out") ?? DEFAULT_OUT_DIR;
  const cacheDir = argValue("--cache") ?? DEFAULT_CACHE_DIR;
  const exe = path.join(outDir, HELPER_NAME);
  const vadOut = path.join(outDir, VAD_NAME);
  const licOut = path.join(outDir, LICENSES_NAME);
  const stampPath = path.join(outDir, STAMP_NAME);

  if (process.platform !== "darwin") {
    // electrobun's dev watcher fs.watch()es every `copy` source dir unconditionally, so a missing dir crashes `bun run dev`.
    await mkdir(outDir, { recursive: true });
    console.log(`${TAG} skipped on ${process.platform} (macOS-only step)`);
    return;
  }
  if (process.arch !== "arm64") fail(`expected an arm64 build host (got ${process.arch}); Agetor only ships arm64`);

  const sourceFiles = [path.join(SRC_DIR, "main.cpp"), path.join(SRC_DIR, "CMakeLists.txt"), path.join(SRC_DIR, LICENSES_NAME)];
  for (const f of sourceFiles) if (!existsSync(f)) fail(`missing helper source ${path.relative(REPO_ROOT, f)}`);

  const whisperDir = path.join(cacheDir, "whisper.cpp");
  const buildDir = path.join(cacheDir, "build");
  const roots = [REPO_ROOT, cacheDir, outDir];
  for (const r of [...roots]) roots.push(await realpathOrSelf(r));
  const configArgs = cmakeConfigureArgs({ sourceDir: SRC_DIR, whisperDir, buildDir, prefixRoots: roots, release: isReleaseBuild(process.env) });

  const devId = process.env.ELECTROBUN_DEVELOPER_ID;
  const identity = devId || "adhoc";
  const sources = await Promise.all(sourceFiles.map(async (f) => ({ name: path.basename(f), data: await readFile(f) })));
  const sourceStamp = [{ name: "script", data: await readFile(import.meta.path) }, ...sources];
  const stamp = buildStamp({ identity, sources: sourceStamp, configArgs });

  // Idempotency, checked before anything that needs cmake or the cache: nothing to do when every output exists, the stamp
  // (identity included) matches and the signature still verifies.
  if (existsSync(exe) && existsSync(vadOut) && existsSync(licOut) && existsSync(stampPath)) {
    if ((await readFile(stampPath, "utf8")) === stamp) {
      try {
        await run(["codesign", "--verify", "--strict", exe], { silent: true });
        console.log(`${TAG} cached at ${path.relative(REPO_ROOT, exe)} — skipping`);
        return;
      } catch {
        console.log(`${TAG} cached helper no longer verifies — rebuilding`);
      }
    }
  }

  // A build is needed from here on, and only a build needs cmake (and the whisper.cpp checkout).
  const cmake = resolveCmake(process.env);
  if ("missing" in cmake) {
    if (isReleaseBuild(process.env)) fail(`${cmake.missing}. ${MISSING_CMAKE_RELEASE_MESSAGE}`);
    await mkdir(outDir, { recursive: true });
    console.warn(`${TAG} WARNING: ${cmake.missing}. The helper is not rebuilt: a helper already in vendor/dictation keeps working, and with none Dictation says it is not in this build. Install cmake (\`brew install cmake\`) and rerun \`bun run vendor:dictation\` to build the helper.`);
    return;
  }

  await mkdir(outDir, { recursive: true });
  await rm(stampPath, { force: true });
  await mkdir(cacheDir, { recursive: true });

  const whisper = await ensureWhisperCpp(cacheDir);

  // The speech detector comes out of the same checkout, so it is pinned by the same commit; its hash is checked as well.
  const vadBytes = new Uint8Array(await readFile(path.join(whisper, VAD_SOURCE_PATH)));
  if (vadBytes.byteLength !== VAD_BYTES || sha256Hex(vadBytes) !== VAD_SHA256) {
    fail(`${VAD_SOURCE_PATH} does not match the pinned Silero VAD v6.2.0 (${VAD_BYTES} bytes, sha256 ${VAD_SHA256})`);
  }

  // A cmake cache written for another checkout (the repo was moved or copied) makes configure fail, so it goes first.
  if (await dropStaleCmakeCache(buildDir, SRC_DIR)) console.log(`${TAG} the cmake cache belongs to another checkout — starting a fresh build tree`);

  console.log(`${TAG} configuring (cmake ${cmake.bin})`);
  await runLogged([cmake.bin, ...configArgs]);
  console.log(`${TAG} compiling ${HELPER_NAME} + whisper.cpp → arm64 (a few minutes the first time)`);
  await runLogged([cmake.bin, "--build", buildDir, "--target", HELPER_NAME, "--parallel", String(Math.max(2, os.cpus().length))]);

  const built = path.join(buildDir, HELPER_NAME);
  if (!existsSync(built)) fail(`cmake did not produce ${built}`);
  await copyFile(built, exe);
  await run(["strip", "-S", "-x", exe]);

  // Sign inside-out: hardened runtime and a secure timestamp under the release Developer ID (notarytool requires both),
  // ad-hoc locally, which is enough for macOS arm64 to load the binary at all. No entitlements (see the header).
  const signArgs = devId ? ["--force", "--options", "runtime", "--timestamp", "--sign", devId] : ["--force", "--sign", "-"];
  console.log(devId ? `${TAG} signing with ${devId}` : `${TAG} signing ad-hoc (set ELECTROBUN_DEVELOPER_ID for release)`);
  await run(["codesign", ...signArgs, exe]);
  await run(["codesign", "--verify", "--strict", exe]);

  await verifyBinary(exe, [os.homedir() === "/" ? "" : os.homedir(), REPO_ROOT]);

  await writeFile(vadOut, vadBytes);
  await copyFile(path.join(SRC_DIR, LICENSES_NAME), licOut);
  await writeFile(stampPath, stamp);
  console.log(`${TAG} ✓ ${path.relative(REPO_ROOT, exe)} (arm64, macOS ${DEPLOYMENT_TARGET}+, ${(statSync(exe).size / 1e6).toFixed(1)} MB)`);
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(`${TAG} ${(e as Error).message}`);
    process.exit(1);
  });
}
