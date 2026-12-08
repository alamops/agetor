#!/usr/bin/env bun
/**
 * Windows release build (`bun run build:win`).
 *
 * Same pipeline as the macOS `build:steps`, with the platform-neutral vendor
 * steps (fetch-tmux downloads psmux; the Swift helpers no-op off macOS) followed
 * by Vite + Electrobun. Electrobun emits a self-extracting `Agetor-Setup.exe`
 * wrapped in `Agetor-Setup.zip` under `artifacts-win/`.
 *
 * MUST RUN ON WINDOWS. Electrobun's build targets its host (`currentTarget =
 * { os: OS, arch: ARCH }`); on macOS this command would produce a macOS app,
 * not a Windows one. Use a Windows machine/VM or the `Release Windows` GitHub
 * Actions workflow. Only the standalone CLI can be cross-built:
 * `bun run build:cli:win` from macOS.
 *
 * `--canary` builds the canary channel.
 */

import { existsSync } from "node:fs";
import * as nodePath from "node:path";
import { ARTIFACTS_DIR } from "./artifacts-dir.ts";

if (process.platform !== "win32") {
  console.error(
    "[build:win] the desktop installer must be built on Windows: Electrobun targets its host OS.\n" +
      "  Use a Windows machine/VM, or run the 'Release Windows' GitHub Actions workflow.\n" +
      "  To cross-build only the standalone CLI from macOS, run: bun run build:cli:win",
  );
  process.exit(1);
}

const CANARY = process.argv.includes("--canary");
process.env.AGETOR_RELEASE_BUILD = "1";

// Prefer Electrobun's already-downloaded native CLI (`.cache/electrobun.exe`).
// The JS launcher copies it into `bin/` before spawning; on a Windows host
// whose security filter denies that copy, running the cache binary directly
// still builds. A fresh checkout has no cache, so it falls back to the
// launcher, which downloads it the normal way.
const ELECTROBUN_CACHE = nodePath.resolve("node_modules", "electrobun", ".cache", "electrobun.exe");
const ELECTROBUN_LAUNCHER = nodePath.resolve("node_modules", "electrobun", "bin", "electrobun.cjs");
function electrobunArgv(...args: string[]): string[] {
  return existsSync(ELECTROBUN_CACHE) ? [ELECTROBUN_CACHE, ...args] : ["bun", ELECTROBUN_LAUNCHER, ...args];
}

function run(argv: string[]): Promise<number> {
  console.log(`$ ${argv.join(" ")}`);
  return Bun.spawn(argv, { stdio: ["inherit", "inherit", "inherit"], env: process.env }).exited;
}

for (const step of [
  "vendor:tmux",
  "vendor:notifier",
  "vendor:keyhelper",
  "vendor:disclaim",
  "vendor:login-item",
  "vendor:daemon",
  "verify:vendor",
]) {
  const code = await run(["bun", "run", step]);
  if (code !== 0) process.exit(code);
}
// Run the package entrypoints with Bun explicitly: on a host with Node on
// PATH, `bunx` can resolve the `.bin` shim through Node, and Vite 8 / rolldown
// needs Bun's `node:util.styleText` export.
let code = await run(["bun", "node_modules/vite/bin/vite.js", "build"]);
if (code !== 0) process.exit(code);
const channel = CANARY ? "canary" : "stable";
code = await run(electrobunArgv("build", `--env=${channel}`));
if (code !== 0) process.exit(code);

// Electrobun's Windows artifacts are `${channel}-win-x64-Agetor-Setup.zip`
// (the first-install download), `${channel}-win-x64-Agetor.tar.zst` (the
// updater bundle) and `${channel}-win-x64-update.json`. Add a stable-named copy
// of the installer zip for a marketing link, and fail loudly if the updater
// tarball is missing (the build would otherwise look successful while Windows
// auto-update 404s).
const { readdir, copyFile } = await import("node:fs/promises");
const path = await import("node:path");
const artifacts = ARTIFACTS_DIR;
const files = await readdir(artifacts).catch(() => [] as string[]);
const zip = files.find((f) => /^[^-]+-win-x64-Agetor-Setup.*\.zip$/.test(f));
if (zip) {
  await copyFile(path.join(artifacts, zip), path.join(artifacts, "Agetor-win-x64.zip"));
}
const tar = `${channel}-win-x64-Agetor.tar.zst`;
if (!files.includes(tar)) {
  console.error(`[build:win] missing ${tar} in artifacts/ — Windows auto-update would 404`);
  process.exit(1);
}
console.log(`[build:win] staged ${tar} and ${zip ? "Agetor-win-x64.zip" : "no installer zip"}`);

code = await run(["bun", "scripts/rename-dmg.ts"]);
process.exit(code);
