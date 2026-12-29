#!/usr/bin/env bun
// Builds vendor/keyhelper/AgetorKeyHelper.app, the Companion's key helper (source: native/keyhelper/). It holds the core
// session key and the Secure Enclave registry key, draws the native pairing window, and is the only process that can use
// either key (docs/specs/remote-readiness-spec.md "Keys and cryptography", grill D2 and D3).
//
// Hand-assembled with swiftc like build-notifier.ts (no Xcode project). Signing:
//
//   AGETOR_KEYHELPER_PROFILE=<path to the Developer ID .provisionprofile, OUTSIDE the repo>
//   ELECTROBUN_DEVELOPER_ID=<"Developer ID Application: … (TEAMID)">
//     -> embeds the profile as Contents/embedded.provisionprofile, fills the entitlements template from the profile's team
//        id (never committed) and signs with the hardened runtime and a timestamp. A profile that doesn't match the signature (another
//        App ID, type or certificate) fails the build, because macOS would kill the helper as it starts (keyhelper-profile.ts).
//   ELECTROBUN_DEVELOPER_ID alone (no profile)
//     -> Developer ID signature with the hardened runtime and a timestamp, but no profile and no entitlements. Notarization
//        accepts it (electrobun never re-signs Contents/Resources/app/bin, and an ad-hoc helper there fails notarization after a
//        full build), but every keychain operation fails with `keychain-unavailable`, as ad hoc. A release refuses it: release.ts
//        and verify-release.ts require the profile, and AGETOR_KEYHELPER_REQUIRE_PROFILE=1 (set by `release:build-only`) makes
//        this script refuse it up front instead of after notarization.
//   --adhoc, or no Developer ID
//     -> ad-hoc signature, no entitlements: enough for `selftest-vectors`, but every keychain operation fails with
//        `keychain-unavailable` (there is no login-keychain fallback, grill D3). Needs no secrets, so CI can run it.
//
// Flags: --adhoc, --out <dir> (default vendor/keyhelper; tests build into a temp dir).
//
// On Windows and Linux the helper is another program, native/keyhelper-pc/ (Rust), built with cargo into
// vendor/keyhelper/agetor-keyhelper[.exe]. Without cargo a local build goes on without the helper, and pairing says that it is
// missing; a release build (AGETOR_RELEASE_BUILD=1) stops.

import { existsSync, statSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { keyHelperRelPath } from "../src/bun/remote/key-helper.ts";
import { keyHelperProfileProblems, parseKeyHelperProfile, signingCertificate } from "./keyhelper-profile.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const SRC_DIR = path.join(REPO_ROOT, "native", "keyhelper");
const SWIFT_FILES = ["main.swift", "Protocol.swift", "Keys.swift", "Revocation.swift", "PairingWindow.swift", "Canonical.swift", "SelfTest.swift"];
const PLIST = path.join(SRC_DIR, "Info.plist");
const ENTITLEMENTS_TEMPLATE = path.join(SRC_DIR, "entitlements.plist.template");

/** The team id from a decoded provisioning profile plist (`security cms -D -i <profile>`). */
export function parseTeamId(profilePlist: string): string | null {
  const m = /<key>TeamIdentifier<\/key>\s*<array>\s*<string>([A-Z0-9]{10})<\/string>/.exec(profilePlist);
  return m ? (m[1] as string) : null;
}

/** The team id a Developer ID identity name ends with, `Developer ID Application: Name (TEAMID)`, if it has one. */
export function teamIdFromIdentity(identity: string): string | null {
  const m = /\(([A-Z0-9]{10})\)\s*$/.exec(identity);
  return m ? (m[1] as string) : null;
}

export function fillEntitlements(template: string, teamId: string): string {
  if (!/^[A-Z0-9]{10}$/.test(teamId)) throw new Error("team id must be 10 characters");
  return template.replaceAll("__TEAM_ID__", teamId);
}

export type KeyHelperSigningMode = "signed" | "devid" | "adhoc";

/**
 * How the helper is signed. `signed` needs the profile and the identity together; an identity alone gives `devid` (notarizable, no
 * keychain); nothing gives `adhoc`. `requireProfile` (a release) turns anything short of `signed` into an error message.
 */
export function keyHelperSigningMode(f: { forceAdhoc: boolean; hasProfile: boolean; hasDevId: boolean; requireProfile: boolean }): KeyHelperSigningMode | { error: string } {
  const mode: KeyHelperSigningMode = f.forceAdhoc ? "adhoc" : f.hasProfile && f.hasDevId ? "signed" : f.hasDevId ? "devid" : "adhoc";
  if (f.requireProfile && mode !== "signed") {
    return {
      error: "AGETOR_KEYHELPER_REQUIRE_PROFILE=1 (a release build) needs both ELECTROBUN_DEVELOPER_ID and AGETOR_KEYHELPER_PROFILE "
        + "(the Developer ID .provisionprofile for dev.agetor.mac.keyhelper, kept outside the repo). See docs/architecture/remote-gateway.md.",
    };
  }
  return mode;
}

function fail(msg: string): never {
  console.error(`[build-keyhelper] ${msg}`);
  process.exit(1);
}

async function run(cmd: string[], opts: { silent?: boolean } = {}): Promise<string> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  if (code !== 0) {
    if (!opts.silent) console.error(err.trim() || out.trim());
    throw new Error(`command failed (${code}): ${cmd.join(" ")}`);
  }
  return out.trim();
}

async function buildPc(outDir: string): Promise<void> {
  // electrobun copies this folder, so it must exist whatever happens next (same as build-notifier.ts).
  await mkdir(outDir, { recursive: true });
  const cargo = Bun.which("cargo");
  if (!cargo) {
    if (process.env.AGETOR_RELEASE_BUILD === "1") fail("cargo is not installed, and a release needs the key helper (https://rustup.rs)");
    console.warn("[build-keyhelper] cargo is not installed: this build can't pair a phone (https://rustup.rs)");
    return;
  }
  const crate = path.join(REPO_ROOT, "native", "keyhelper-pc");
  const name = keyHelperRelPath();
  console.log(`[build-keyhelper] compiling native/keyhelper-pc for ${process.platform} ${process.arch}`);
  // Run from the crate, whose rust-toolchain.toml names the compiler.
  const code = await Bun.spawn([cargo, "build", "--release", "--locked"], { cwd: crate, stdio: ["ignore", "inherit", "inherit"] }).exited;
  if (code !== 0) fail(`cargo ended with ${code}`);
  await copyFile(path.join(crate, "target", "release", name), path.join(outDir, name));
  console.log(`[build-keyhelper] ✓ ${name}`);
}

async function main() {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const outDir = outIdx >= 0 && args[outIdx + 1] ? path.resolve(args[outIdx + 1] as string) : path.join(REPO_ROOT, "vendor", "keyhelper");
  const forceAdhoc = args.includes("--adhoc");

  const app = path.join(outDir, "AgetorKeyHelper.app");
  const contents = path.join(app, "Contents");
  const exe = path.join(contents, "MacOS", "keyhelper");
  const stampFile = path.join(outDir, ".signed-by");

  if (process.platform !== "darwin") return buildPc(outDir);
  if (process.arch !== "arm64") fail(`expected an arm64 build host (got ${process.arch}); Agetor only ships arm64`);
  const sources = [...SWIFT_FILES.map((f) => path.join(SRC_DIR, f)), PLIST, ENTITLEMENTS_TEMPLATE];
  for (const s of sources) if (!existsSync(s)) fail(`missing helper source ${path.relative(REPO_ROOT, s)}`);

  const profilePath = process.env.AGETOR_KEYHELPER_PROFILE;
  const devId = process.env.ELECTROBUN_DEVELOPER_ID;
  const picked = keyHelperSigningMode({
    forceAdhoc,
    hasProfile: !!profilePath,
    hasDevId: !!devId,
    requireProfile: process.env.AGETOR_KEYHELPER_REQUIRE_PROFILE === "1",
  });
  if (typeof picked !== "string") fail(picked.error);
  const mode: KeyHelperSigningMode = picked;
  let teamId: string | null = null;
  let decoded = "";
  if (mode === "signed") {
    if (!existsSync(profilePath)) fail(`AGETOR_KEYHELPER_PROFILE does not exist: ${profilePath}`);
    decoded = await run(["security", "cms", "-D", "-i", profilePath]);
    teamId = parseTeamId(decoded);
    if (!teamId) fail("could not read the team id from the provisioning profile");
    const idTeam = teamIdFromIdentity(devId);
    if (idTeam && idTeam !== teamId) fail(`the profile's team (${teamId}) is not the signing identity's team (${idTeam})`);
  } else if (mode === "devid") {
    console.warn("[build-keyhelper] ELECTROBUN_DEVELOPER_ID is set but AGETOR_KEYHELPER_PROFILE is not: signing with Developer ID and no profile.");
  } else if (!forceAdhoc && profilePath) {
    console.warn("[build-keyhelper] AGETOR_KEYHELPER_PROFILE is set but ELECTROBUN_DEVELOPER_ID is not; building ad hoc.");
  }

  const stamp = mode === "signed" ? `${devId}|${profilePath}|${statSync(profilePath as string).mtimeMs}` : mode === "devid" ? `devid|${devId}` : "adhoc";
  if (existsSync(exe) && existsSync(stampFile)) {
    const newest = Math.max(...sources.map((s) => statSync(s).mtimeMs), statSync(new URL(import.meta.url).pathname).mtimeMs);
    if (statSync(exe).mtimeMs >= newest && (await readFile(stampFile, "utf8")).trim() === stamp) {
      console.log(`[build-keyhelper] cached at ${path.relative(REPO_ROOT, app)}: skipping`);
      return;
    }
  }

  await rm(app, { recursive: true, force: true });
  await mkdir(path.join(contents, "MacOS"), { recursive: true });
  await mkdir(path.join(contents, "Resources"), { recursive: true });

  console.log("[build-keyhelper] compiling native/keyhelper → arm64");
  await run([
    "xcrun", "swiftc", "-O",
    "-target", "arm64-apple-macos13",
    "-framework", "AppKit",
    "-framework", "CoreImage",
    "-framework", "CryptoKit",
    "-framework", "LocalAuthentication",
    "-framework", "Security",
    ...SWIFT_FILES.map((f) => path.join(SRC_DIR, f)),
    "-o", exe,
  ]);

  await copyFile(PLIST, path.join(contents, "Info.plist"));
  await writeFile(path.join(contents, "PkgInfo"), "APPL????");

  if (mode === "signed") {
    await copyFile(profilePath as string, path.join(contents, "embedded.provisionprofile"));
    const entitlements = path.join(outDir, "entitlements.generated.plist");
    await writeFile(entitlements, fillEntitlements(await readFile(ENTITLEMENTS_TEMPLATE, "utf8"), teamId as string));
    console.log(`[build-keyhelper] signing with ${devId} (hardened runtime, embedded profile)`);
    await run(["codesign", "--force", "--options", "runtime", "--timestamp", "--entitlements", entitlements, "--sign", devId as string, app]);
    await rm(entitlements, { force: true });
  } else if (mode === "devid") {
    console.warn("[build-keyhelper] no profile, no entitlements: notarizable, but keychain operations will fail (set AGETOR_KEYHELPER_PROFILE to pair).");
    await run(["codesign", "--force", "--options", "runtime", "--timestamp", "--sign", devId as string, app]);
  } else {
    console.warn("[build-keyhelper] signing ad hoc with no entitlements: `selftest-vectors` works, keychain operations will fail.");
    console.warn("[build-keyhelper] set AGETOR_KEYHELPER_PROFILE and ELECTROBUN_DEVELOPER_ID for a helper that can pair.");
    await run(["codesign", "--force", "--sign", "-", app]);
  }
  await run(["codesign", "--verify", "--strict", app]);
  if (mode === "signed") {
    const signedWith = await signingCertificate(app, run);
    const problems = keyHelperProfileProblems(parseKeyHelperProfile(decoded), teamId as string, signedWith ?? "(unreadable)");
    if (problems.length) {
      await rm(app, { recursive: true, force: true });
      fail(`macOS would refuse to start this helper:\n${problems.map((p) => `  - ${p}`).join("\n")}\n`
        + "Edit the profile at https://developer.apple.com/account/resources/profiles/list, download it again and point AGETOR_KEYHELPER_PROFILE at it.");
    }
  }
  await writeFile(stampFile, `${stamp}\n`);

  const arch = await run(["lipo", "-archs", exe]);
  if (arch.trim() !== "arm64") fail(`built binary is '${arch}', expected arm64`);
  console.log(`[build-keyhelper] ✓ ${path.relative(REPO_ROOT, app)} (${arch}, ${mode})`);
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(`[build-keyhelper] ${(e as Error).message}`);
    process.exit(1);
  });
}
