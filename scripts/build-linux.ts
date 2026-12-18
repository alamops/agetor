#!/usr/bin/env bun
/**
 * Linux release build (`bun run build:linux`).
 *
 * Same pipeline as the macOS `build:steps`, with the platform-neutral vendor
 * steps (the Swift helpers no-op off macOS) followed by Vite + Electrobun.
 * Electrobun writes, under `artifacts-linux/`:
 *
 *   - `<channel>-linux-<arch>-Agetor-Setup.tar.gz`: the first-install download (a
 *     self-extracting `installer` plus a README). Running `installer` unpacks
 *     the app under `~/.local/share/` and adds a desktop entry.
 *   - `<channel>-linux-<arch>-Agetor.tar.zst`: the updater bundle.
 *   - `<channel>-linux-<arch>-update.json`: the updater manifest.
 *
 * This script adds an unversioned copy of the installer, `Agetor-linux-<arch>.tar.gz`,
 * for a stable download link, and fails loudly when the updater bundle or the
 * manifest is missing (the build would otherwise look fine while Linux
 * auto-update 404s).
 *
 * MUST RUN ON LINUX. Electrobun's build targets its host (`currentTarget =
 * { os: OS, arch: ARCH }`), so on macOS or Windows this would emit that
 * platform's app. Use a Linux machine/VM or the `Release Linux` GitHub Actions
 * workflow. The standalone CLI can be cross-built from any host:
 * `bun run build:cli:linux`.
 *
 * `--canary` builds the canary channel. docs/architecture/linux.md.
 */

import { copyFileSync, existsSync, readdirSync } from "node:fs";
import * as nodePath from "node:path";
import { ARTIFACTS_DIR } from "./artifacts-dir.ts";
import { linuxArtifactNames, linuxArch } from "./linux-artifacts.ts";

if (process.platform !== "linux") {
  console.error(
    "[build:linux] the desktop app must be built on Linux: Electrobun targets its host OS.\n" +
      "  Use a Linux machine/VM, or run the 'Release Linux' GitHub Actions workflow.\n" +
      "  To cross-build only the standalone CLI, run: bun run build:cli:linux",
  );
  process.exit(1);
}

const arch = linuxArch(process.arch);
if (!arch) {
  console.error(`[build:linux] unsupported CPU architecture ${process.arch}: Agetor ships Linux builds for x64 and arm64.`);
  process.exit(1);
}

const CANARY = process.argv.includes("--canary");
const channel = CANARY ? "canary" : "stable";
process.env.AGETOR_RELEASE_BUILD = "1";

function run(argv: string[]): Promise<number> {
  console.log(`$ ${argv.join(" ")}`);
  return Bun.spawn(argv, { stdio: ["inherit", "inherit", "inherit"], env: process.env }).exited;
}

for (const step of [
  "vendor:notifier",
  "vendor:keyhelper",
  "vendor:disclaim",
  "vendor:git-helper",
  "vendor:login-item",
  "vendor:daemon",
  "verify:vendor",
]) {
  const code = await run(["bun", "run", step]);
  if (code !== 0) process.exit(code);
}

// Run the package entrypoints with Bun explicitly: on a host with Node on PATH,
// `bunx` can resolve the `.bin` shim through Node, and Vite 8 / rolldown needs
// Bun's `node:util.styleText` export.
let code = await run(["bun", "node_modules/vite/bin/vite.js", "build"]);
if (code !== 0) process.exit(code);
code = await run(["bun", "node_modules/electrobun/bin/electrobun.cjs", "build", `--env=${channel}`]);
if (code !== 0) process.exit(code);

const names = linuxArtifactNames(channel, arch);
const files = existsSync(ARTIFACTS_DIR) ? readdirSync(ARTIFACTS_DIR) : [];
const missing = [names.installer, names.updateBundle, names.updateJson].filter((f) => !files.includes(f));
if (missing.length) {
  console.error(
    `[build:linux] missing ${missing.join(", ")} in ${ARTIFACTS_DIR}/ (found: ${files.join(", ") || "nothing"}).` +
      " Without the updater bundle and manifest, Linux auto-update would 404.",
  );
  process.exit(1);
}

copyFileSync(nodePath.join(ARTIFACTS_DIR, names.installer), nodePath.join(ARTIFACTS_DIR, names.download));
console.log(`[build:linux] staged ${names.updateBundle}, ${names.updateJson} and ${names.download}`);
