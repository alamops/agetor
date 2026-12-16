#!/usr/bin/env bun
// Builds vendor/git-helper/AgetorGit.app — a tiny Developer-ID-signed arm64
// app bundle (source: native/git-helper/) that runs `git` as a child while
// remaining the TCC-responsible third-party process. The packaged app ships it
// under Contents/Resources/app/bin (electrobun.config.ts build.copy); the
// runtime resolver (src/bun/git-helper.ts) points at it and coreSpawn wraps
// every `git` spawn with it while permission isolation is on.
//
// Why a real .app bundle with an Info.plist: macOS TCC denies prompts for Apple
// platform binaries such as /usr/bin/git. A third-party signed bundle with
// usage descriptions can show the one-time "Agetor would like to access files
// on a removable volume" prompt and remember the grant in System Settings ->
// Privacy & Security -> Files & Folders. Git and its hooks inherit this
// helper's identity, never Agetor's own TCC grants.
//
// SIGNING IS LOAD-BEARING, like build-disclaim.ts / build-notifier.ts:
// Electrobun never re-signs Contents/Resources/app/bin, so this script applies
// the Developer ID + hardened runtime + secure timestamp signature that ships
// (ad-hoc only for local runs, which fails notarization if reused for release).
//
// Idempotent: skips when the built executable is newer than its sources and
// its .signed-by stamp records the identity we'd sign with now.

import { existsSync, statSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const SRC_DIR = path.join(REPO_ROOT, "native", "git-helper");
const SRC = path.join(SRC_DIR, "git-helper.c");
const PLIST = path.join(SRC_DIR, "Info.plist");
const ICONSET = path.join(REPO_ROOT, "src", "assets", "agetor.iconset");

const OUT_DIR = path.join(REPO_ROOT, "vendor", "git-helper");
const APP = path.join(OUT_DIR, "AgetorGit.app");
const CONTENTS = path.join(APP, "Contents");
const EXE = path.join(CONTENTS, "MacOS", "git-helper");
const STAMP = path.join(OUT_DIR, ".signed-by");

function fail(msg: string): never {
  console.error(`[build-git-helper] ${msg}`);
  process.exit(1);
}

async function run(cmd: string[]): Promise<string> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  const code = await p.exited;
  if (code !== 0) {
    console.error(err.trim() || out.trim());
    throw new Error(`command failed (${code}): ${cmd.join(" ")}`);
  }
  return out.trim();
}

async function main() {
  if (process.platform !== "darwin") {
    // Electrobun's dev watcher fs.watch()es every copy source dir
    // unconditionally, including vendor/git-helper.
    await mkdir(OUT_DIR, { recursive: true });
    console.log(`[build-git-helper] skipped on ${process.platform} (macOS-only step)`);
    return;
  }
  if (process.arch !== "arm64") {
    fail(`expected an arm64 build host (got ${process.arch}); Agetor only ships arm64`);
  }
  if (!existsSync(SRC) || !existsSync(PLIST)) {
    fail(`missing helper sources at ${path.relative(REPO_ROOT, SRC_DIR)}/`);
  }

  await mkdir(OUT_DIR, { recursive: true });
  const devId = process.env.ELECTROBUN_DEVELOPER_ID;
  const desiredIdentity = devId || "adhoc";

  if (
    existsSync(EXE) &&
    existsSync(path.join(CONTENTS, "Info.plist")) &&
    existsSync(STAMP)
  ) {
    const exeMtime = statSync(EXE).mtimeMs;
    const selfPath = fileURLToPath(import.meta.url);
    const sources = [SRC, PLIST, selfPath, ...(existsSync(ICONSET) ? [ICONSET] : [])];
    const newestSource = Math.max(...sources.map((s) => statSync(s).mtimeMs));
    const stamp = (await readFile(STAMP, "utf8")).trim();
    if (exeMtime >= newestSource && stamp === desiredIdentity) {
      console.log(`[build-git-helper] cached at ${path.relative(REPO_ROOT, APP)} — skipping`);
      return;
    }
  }

  // Drop the completion stamp before touching APP: a failed rebuild must never
  // leave the previous stamp next to a partial bundle for the next cache hit.
  await rm(STAMP, { force: true });
  await rm(APP, { recursive: true, force: true });
  await mkdir(path.join(CONTENTS, "MacOS"), { recursive: true });
  await mkdir(path.join(CONTENTS, "Resources"), { recursive: true });

  console.log(`[build-git-helper] compiling ${path.relative(REPO_ROOT, SRC)} → arm64`);
  await run([
    "clang", "-arch", "arm64", "-mmacosx-version-min=13.0",
    "-O2", "-Wall", "-o", EXE, SRC,
  ]);

  await copyFile(PLIST, path.join(CONTENTS, "Info.plist"));
  await writeFile(path.join(CONTENTS, "PkgInfo"), "APPL????");

  if (existsSync(ICONSET)) {
    try {
      await run(["iconutil", "-c", "icns", ICONSET, "-o", path.join(CONTENTS, "Resources", "icon.icns")]);
    } catch {
      console.warn("[build-git-helper] icon build failed — shipping without a custom icon");
    }
  }

  const signArgs = devId
    ? ["--force", "--options", "runtime", "--timestamp", "--sign", devId]
    : ["--force", "--sign", "-"];
  console.log(
    devId
      ? `[build-git-helper] signing with ${devId}`
      : "[build-git-helper] signing ad-hoc (set ELECTROBUN_DEVELOPER_ID for release)",
  );
  await run(["codesign", ...signArgs, APP]);
  await run(["codesign", "--verify", "--strict", APP]);

  const arch = await run(["lipo", "-archs", EXE]);
  if (arch.trim() !== "arm64") {
    fail(`built binary is '${arch}', expected arm64 (no Rosetta / x86_64 allowed)`);
  }
  // Only a fully built, signed and validated bundle earns the cache stamp.
  await writeFile(STAMP, `${desiredIdentity}\n`);
  console.log(`[build-git-helper] ✓ ${path.relative(REPO_ROOT, APP)} (${arch})`);
}

main().catch((e) => {
  console.error(`[build-git-helper] ${(e as Error).message}`);
  process.exit(1);
});
