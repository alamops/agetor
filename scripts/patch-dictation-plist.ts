#!/usr/bin/env bun
// Gives the app OUR microphone permission text and its real minimum macOS version
// (docs/plans/agetor-whisper.md §2.2, T2). Run by Electrobun as the `postBuild` and
// the `postWrap` hooks (electrobun.config.ts, `scripts`), once on each Info.plist:
//
//   postBuild  the INNER app (build/<env>/Agetor.app/Contents/Info.plist), before
//              Electrobun codesigns it and packs it into the wrapper's tar.zst.
//   postWrap   the WRAPPER app (ELECTROBUN_WRAPPER_BUNDLE_PATH), before the wrapper
//              is signed. Electrobun writes the wrapper's plist from the string it
//              built before any hook ran, so patching the inner one never reaches it.
//
// WHY A HOOK. The entitlement `com.apple.security.device.audio-input` must be the
// boolean `true` (a string value would be signed as a string, and macOS may refuse
// it), and for `true` Electrobun's `generateUsageDescriptions` writes a generic
// NSMicrophoneUsageDescription ("This app requires access for audio input"). macOS
// shows that text in the permission prompt, so we replace it here. Electrobun also
// writes no LSMinimumSystemVersion; the helper and the app's native wrapper need
// macOS 14, so we set it.
//
// A hook that exits non-zero fails the build, and so does every problem here: a
// missing plist, a plutil error, or a value that does not read back as written. The
// only quiet exit is a target OS that has no Info.plist at all (Linux and Windows
// builds).
//
// Which plist a hook run patches is decided by the environment Electrobun gives it:
// ELECTROBUN_WRAPPER_BUNDLE_PATH set means postWrap, otherwise postBuild. A path
// argument overrides both, for a manual run on any Info.plist:
//
//   bun scripts/patch-dictation-plist.ts path/to/Info.plist

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** The text macOS shows in the microphone prompt. */
export const DICTATION_USAGE_TEXT = "Agetor uses the microphone when you dictate into a text field. Audio stays on this Mac.";
/** The dictation helper is built for macOS 14.0, and so is the app's native wrapper. */
export const DICTATION_MIN_OS = "14.0";
export const USAGE_KEY = "NSMicrophoneUsageDescription";
export const MIN_OS_KEY = "LSMinimumSystemVersion";

export interface PatchOptions {
  usageText?: string;
  minOS?: string;
}

/** What an Info.plist holds for the two keys. `null` is "the key is absent". */
export interface PlistValues {
  usageText: string | null;
  minOS: string | null;
}

function plutil(args: string[]): { code: number; out: string; err: string } {
  // Bounded: plutil answers in milliseconds, and one that never returns would hang the build (or a test run) for good.
  const p = Bun.spawnSync(["plutil", ...args], { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  // Thrown, not returned: a timed-out `-extract` must never read as "the key is absent".
  if (p.exitedDueToTimeout) throw new Error(`plutil ${args[0] ?? ""} did not finish within 60 s`);
  return { code: p.exitCode ?? -1, out: p.stdout.toString(), err: p.stderr.toString().trim() };
}

/** One string value of an Info.plist, or null when the key is absent. Throws when the file is missing or is not a plist. */
function readString(plistPath: string, key: string): string | null {
  const r = plutil(["-extract", key, "raw", "-o", "-", plistPath]);
  if (r.code === 0) return r.out.endsWith("\n") ? r.out.slice(0, -1) : r.out;
  // plutil exits 1 for both "no such key" and a broken file. Lint tells them apart, so a corrupt plist is never read as "absent".
  const lint = plutil(["-lint", plistPath]);
  if (lint.code !== 0) throw new Error(`${plistPath} is not a valid plist: ${lint.out.trim() || lint.err}`);
  return null;
}

/** The permission text and the minimum OS an Info.plist holds now. Throws when the file is missing or is not a plist. */
export function readPlistValues(plistPath: string): PlistValues {
  if (!existsSync(plistPath)) throw new Error(`Info.plist not found: ${plistPath}`);
  return { usageText: readString(plistPath, USAGE_KEY), minOS: readString(plistPath, MIN_OS_KEY) };
}

/**
 * Sets NSMicrophoneUsageDescription and LSMinimumSystemVersion in one Info.plist and reads both back. Idempotent: a second run
 * rewrites the same two values. Throws (never returns quietly) when the plist is missing or invalid, plutil fails, or a value does
 * not read back as written, so a build hook that calls it fails the build.
 */
export function patchInfoPlist(plistPath: string, opts: PatchOptions = {}): PlistValues {
  const usageText = opts.usageText ?? DICTATION_USAGE_TEXT;
  const minOS = opts.minOS ?? DICTATION_MIN_OS;
  if (!existsSync(plistPath)) throw new Error(`Info.plist not found: ${plistPath}`);
  // `-replace` adds a missing key and overwrites an existing one, and keeps the file's format.
  for (const [key, value] of [[USAGE_KEY, usageText], [MIN_OS_KEY, minOS]] as const) {
    const r = plutil(["-replace", key, "-string", value, plistPath]);
    if (r.code !== 0) throw new Error(`plutil -replace ${key} failed on ${plistPath}: ${(r.err || r.out).trim()}`);
  }
  const written = readPlistValues(plistPath);
  if (written.usageText !== usageText) throw new Error(`${USAGE_KEY} in ${plistPath} reads back as ${JSON.stringify(written.usageText)}`);
  if (written.minOS !== minOS) throw new Error(`${MIN_OS_KEY} in ${plistPath} reads back as ${JSON.stringify(written.minOS)}`);
  return written;
}

/**
 * The Info.plist this hook run patches, from the environment Electrobun gives a hook. `listApps` reads the build folder (injectable
 * for tests). Throws when the build folder is unknown or does not hold exactly one .app.
 */
export function resolveTargetPlist(
  env: Record<string, string | undefined>,
  listApps: (dir: string) => string[] = (dir) => readdirSync(dir).filter((n) => n.endsWith(".app")),
): string {
  const wrapper = env.ELECTROBUN_WRAPPER_BUNDLE_PATH;
  if (wrapper) return join(wrapper, "Contents", "Info.plist");
  const buildDir = env.ELECTROBUN_BUILD_DIR;
  if (!buildDir) throw new Error("ELECTROBUN_BUILD_DIR is not set: run this script as an Electrobun postBuild or postWrap hook, or pass the Info.plist path");
  const apps = listApps(buildDir);
  if (apps.length !== 1) throw new Error(`expected exactly one .app in ${buildDir}, found ${apps.length}`);
  return join(buildDir, apps[0]!, "Contents", "Info.plist");
}

/** The hook / CLI entry. Returns the plist it patched, or null when the target OS has no Info.plist. */
export function runPatch(env: Record<string, string | undefined>, args: string[]): string | null {
  const target = env.ELECTROBUN_OS;
  if (args.length === 0 && target !== undefined && target !== "macos") {
    console.log(`[patch-dictation-plist] skipped: ${target} builds have no Info.plist`);
    return null;
  }
  if (args.length > 1) throw new Error("usage: bun scripts/patch-dictation-plist.ts [path to Info.plist]");
  const plist = args[0] ?? resolveTargetPlist(env);
  patchInfoPlist(plist);
  console.log(`[patch-dictation-plist] ✓ ${plist}: ${USAGE_KEY} and ${MIN_OS_KEY}=${DICTATION_MIN_OS}`);
  return plist;
}

if (import.meta.main) {
  try {
    runPatch(process.env, process.argv.slice(2));
  } catch (err) {
    console.error(`[patch-dictation-plist] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
