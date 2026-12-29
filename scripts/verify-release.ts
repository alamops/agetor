#!/usr/bin/env bun
// Post-release verification: confirms every DMG in artifacts/ is properly
// signed, notarized, and stapled, then prints a summary with path + SHA-256
// for each.
//
// It also checks the always-on background host's packaging
// (docs/plans/always-on-host.md §3.9, A14): the login-item helper in
// Contents/MacOS, the two LaunchAgent plists in Contents/Library/LaunchAgents
// and the daemon JS bundles in Contents/Resources/app/daemon. Those live in
// the INNER bundle, which electrobun packs into the wrapper's
// Resources/<hash>.tar.zst, so the check extracts it first. The layout check
// is a plain function of an .app path (`verifyBackgroundLayout`), exercisable
// on a hand-assembled bundle:
//
//   bun scripts/verify-release.ts --layout path/to/Some.app
//
// The agent host's packaging (docs/plans/agent-host-claude-sdk.md T13) is checked too: the daemon
// folder holds agent-host.js, the main bundle carries the patched Electrobun update script
// (patches/electrobun@*.patch, P24: the Windows update waits only for programs running from the
// app's own folder), the update address is the stable one on a stable build, and a Windows app folder
// bundles the expected Bun (`--windows-layout`, run by the Windows release job):
//
//   bun scripts/verify-release.ts --windows-layout path/to/build-win/stable-win-x64/Agetor [--channel stable]
//
// and a Linux updater bundle is unpacked and checked the same way (`--linux-bundle`, run by the Linux release job):
//
//   bun scripts/verify-release.ts --linux-bundle artifacts-linux/stable-linux-x64-Agetor.tar.zst [--channel stable]
//
// And the dictation helper's packaging (docs/plans/agetor-whisper.md T2): the
// helper, its voice-activity model and licences in Contents/Resources/app/bin,
// the microphone entitlement (the boolean true) and both Info.plists. See
// `verifyDictationLayout` (inner bundle) and `verifyDictationWrapper`.

import { createHash } from "node:crypto";
import { existsSync, rmSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

import {
  DEFAULT_UPDATE_BASE_URL,
  MIN_WINDOWS_BUN_VERSION,
  STOCK_BUN_WAIT_LINE,
  UPDATE_SCRIPT_FALLBACK_LINE,
  UPDATE_SCRIPT_MARKER,
  WINDOWS_BUN_VERSION,
  compareVersions,
} from "./build-channel.ts";
import { ADDRESS_FILES } from "../src/bun/remote/address-keys.ts";
import { keyHelperRelPath } from "../src/bun/remote/key-helper.ts";
import { keyHelperProfileProblems, parseKeyHelperProfile, signingCertificate } from "./keyhelper-profile.ts";
import { DICTATION_MIN_OS, DICTATION_USAGE_TEXT, MIN_OS_KEY, USAGE_KEY, readPlistValues, type PlistValues } from "./patch-dictation-plist.ts";
import { verifyVendorSigning } from "./verify-vendor-signing.ts";

const APP_NAME = "Agetor";

function fail(msg: string): never {
  console.error(`\n❌ ${msg}\n`);
  process.exit(1);
}

async function run(cmd: string[]): Promise<string> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  const code = await p.exited;
  const out = (stdout + stderr).trim();
  if (code !== 0) {
    console.error(out);
    fail(`command failed: ${cmd.join(" ")}`);
  }
  return out;
}


// --- background host layout ------------------------------------------------

/** Team that owns the Developer ID certificate every release is signed with. */
const TEAM_ID = "ZQG3522LY7";
const BUNDLE_ID = "sh.alamops.agetor";
/** Relative to the .app root. */
const HELPER_REL = "Contents/MacOS/agetor-login-item";
/**
 * One plist per channel, Label == file stem. Kept in step with
 * LOGIN_ITEM_LABELS in src/bun/daemon-mode.ts by hand (this script imports
 * nothing from src/).
 */
const PLIST_LABELS = ["sh.alamops.agetor.daemon", "sh.alamops.agetor.canary.daemon"];
const DAEMON_JS = ["login-daemon.js", "headless.js", "agent-host.js"];

export interface LayoutCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

async function runCode(cmd: string[]): Promise<{ code: number; out: string }> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  return { code: await p.exited, out: (stdout + stderr).trim() };
}

/**
 * Checks the background host's files inside one built .app (the inner bundle,
 * i.e. the one holding Contents/MacOS/<launcher>). Never throws and never
 * exits: every problem is a failed LayoutCheck, so the caller prints one line
 * per check and decides.
 */
export async function verifyBackgroundLayout(app: string): Promise<LayoutCheck[]> {
  const checks: LayoutCheck[] = [];
  const add = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail });

  // 1. The helper: present, and signed the way notarization and SMAppService
  //    both need. Electrobun signs everything under Contents/MacOS; this
  //    proves it actually did for a file added through build.copy (A14).
  const helper = join(app, HELPER_REL);
  if (!existsSync(helper)) {
    add("helper exists", false, `${HELPER_REL} is missing`);
  } else {
    add("helper exists", true, HELPER_REL);
    const sig = await runCode(["codesign", "-dvv", helper]);
    if (sig.code !== 0) {
      add("helper signed", false, "codesign -dvv failed — the helper is not signed");
    } else {
      const authority = sig.out.match(/Authority=(.+)/)?.[1] ?? "(none)";
      add(
        "helper Developer ID",
        authority.startsWith("Developer ID Application"),
        `Authority=${authority}`,
      );
      add(
        "helper hardened runtime",
        /flags=[^\s]*runtime/.test(sig.out),
        sig.out.match(/flags=\S+/)?.[0] ?? "no flags",
      );
      const team = sig.out.match(/TeamIdentifier=(.+)/)?.[1] ?? "(none)";
      add("helper team", team === TEAM_ID, `TeamIdentifier=${team}, expected ${TEAM_ID}`);
    }
  }

  // 2. The plists: lint + every key SMAppService/launchd depend on. `status`
  //    can't tell us a plist is wrong (a bad one registers fine and then dies
  //    with EX_CONFIG 78 at load), so we read the files.
  const agents = join(app, "Contents", "Library", "LaunchAgents");
  for (const label of PLIST_LABELS) {
    const rel = `Contents/Library/LaunchAgents/${label}.plist`;
    const file = join(agents, `${label}.plist`);
    if (!existsSync(file)) {
      add(`plist ${label}`, false, `${rel} is missing`);
      continue;
    }
    const lint = await runCode(["plutil", "-lint", file]);
    add(`plist ${label} lint`, lint.code === 0, lint.code === 0 ? "plutil -lint OK" : lint.out);
    if (lint.code !== 0) continue;

    const conv = await runCode(["plutil", "-convert", "json", "-o", "-", file]);
    let plist: Record<string, unknown>;
    try {
      plist = JSON.parse(conv.out) as Record<string, unknown>;
    } catch {
      add(`plist ${label} keys`, false, `plutil could not convert it to JSON: ${conv.out}`);
      continue;
    }
    const problems: string[] = [];
    if (plist.Label !== label) problems.push(`Label is ${JSON.stringify(plist.Label)}`);
    if (plist.BundleProgram !== HELPER_REL) {
      problems.push(`BundleProgram is ${JSON.stringify(plist.BundleProgram)}`);
    }
    const args = plist.ProgramArguments;
    if (!Array.isArray(args) || args.join(" ") !== "agetor-login-item run") {
      problems.push(`ProgramArguments is ${JSON.stringify(args)}`);
    }
    if (plist.ProcessType !== "Interactive") {
      problems.push(`ProcessType is ${JSON.stringify(plist.ProcessType)}`);
    }
    if (plist.RunAtLoad !== true) problems.push(`RunAtLoad is ${JSON.stringify(plist.RunAtLoad)}`);
    const keepAlive = plist.KeepAlive as { SuccessfulExit?: unknown } | undefined;
    if (!keepAlive || typeof keepAlive !== "object" || keepAlive.SuccessfulExit !== false) {
      problems.push(`KeepAlive is ${JSON.stringify(plist.KeepAlive)}, want SuccessfulExit=false`);
    }
    const assoc = plist.AssociatedBundleIdentifiers;
    if (!Array.isArray(assoc) || !assoc.includes(BUNDLE_ID)) {
      problems.push(`AssociatedBundleIdentifiers is ${JSON.stringify(assoc)}`);
    }
    add(
      `plist ${label} keys`,
      problems.length === 0,
      problems.length
        ? problems.join("; ")
        : "Label, BundleProgram, ProgramArguments, ProcessType, RunAtLoad, KeepAlive, AssociatedBundleIdentifiers",
    );
    // launchd resolves BundleProgram against the bundle; a path that doesn't
    // exist there is the classic EX_CONFIG (78) after a "successful" register.
    const program = typeof plist.BundleProgram === "string" ? plist.BundleProgram : "";
    const found = !!program && existsSync(join(app, program));
    add(
      `plist ${label} BundleProgram resolves`,
      found,
      program ? `${program} → ${found ? "exists" : "NOT FOUND in the bundle"}` : "no BundleProgram",
    );
  }

  // 3. The daemon JS the helper's `run` command execs.
  for (const name of DAEMON_JS) {
    const rel = `Contents/Resources/app/daemon/${name}`;
    const ok = existsSync(join(app, rel));
    add(`daemon ${name}`, ok, ok ? rel : `${rel} is missing`);
  }
  return checks;
}

// --- the Companion's key helper and the dark release -----------------------------------------------------------------------

/** Where the key helper lives in the inner bundle: with the other nested helpers, never in Contents/MacOS (electrobun would re-sign it). */
const KEYHELPER_REL = "Contents/Resources/app/bin/AgetorKeyHelper.app";
const KEYHELPER_GROUP_SUFFIX = "dev.agetor.mac.keyhelper";

type RunFn = (cmd: string[]) => Promise<{ code: number; out: string }>;

/** The team a decoded provisioning profile (`security cms -D`) names. */
export function profileTeamId(decoded: string): string | null {
  return /<key>TeamIdentifier<\/key>\s*<array>\s*<string>([A-Z0-9]{10})<\/string>/.exec(decoded)?.[1] ?? null;
}

/**
 * The key helper's packaging in one built inner .app: at Contents/Resources/app/bin (not in Contents/MacOS), `codesign --verify --strict`,
 * the embedded profile's team equal to the signature's team, a profile that macOS accepts for this signature, and the keychain entitlement
 * for that team's group. Fails closed: a missing
 * helper, a missing profile or an unreadable signature is a failed check. `run` is injectable so tests need no signed bundle.
 */
export async function verifyKeyHelperLayout(app: string, deps: { run?: RunFn } = {}): Promise<LayoutCheck[]> {
  const run = deps.run ?? runCode;
  const checks: LayoutCheck[] = [];
  const add = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail });

  const wrongPlace = join(app, "Contents", "MacOS", "AgetorKeyHelper.app");
  add("key helper not in Contents/MacOS", !existsSync(wrongPlace), existsSync(wrongPlace) ? "found in Contents/MacOS: electrobun would re-sign it and drop its profile" : "ok");
  const helper = join(app, KEYHELPER_REL);
  if (!existsSync(helper)) {
    add("key helper exists", false, `${KEYHELPER_REL} is missing`);
    return checks;
  }
  add("key helper exists", true, KEYHELPER_REL);

  const verify = await run(["codesign", "--verify", "--strict", "--verbose=2", helper]);
  add("key helper signature valid", verify.code === 0, verify.code === 0 ? "codesign --verify --strict" : verify.out);

  const profile = join(helper, "Contents", "embedded.provisionprofile");
  if (!existsSync(profile)) {
    add("key helper profile embedded", false, "Contents/embedded.provisionprofile is missing");
    return checks;
  }
  add("key helper profile embedded", true, "Contents/embedded.provisionprofile");

  const sig = await run(["codesign", "-dvv", helper]);
  const sigTeam = sig.out.match(/TeamIdentifier=(.+)/)?.[1] ?? "(none)";
  const decoded = await run(["security", "cms", "-D", "-i", profile]);
  const profTeam = decoded.code === 0 ? profileTeamId(decoded.out) : null;
  add("key helper team matches its profile", profTeam !== null && profTeam === sigTeam, `signature ${sigTeam}, profile ${profTeam ?? "(unreadable)"}`);
  const problems = keyHelperProfileProblems(parseKeyHelperProfile(decoded.code === 0 ? decoded.out : ""), sigTeam, (await signingCertificate(helper, run)) ?? "(unreadable)");
  add("key helper starts with its profile", problems.length === 0, problems.join("; ") || "App ID, type, keychain group and certificate match");
  add("key helper team is the release team", sigTeam === TEAM_ID, `TeamIdentifier=${sigTeam}, expected ${TEAM_ID}`);

  const ent = await run(["codesign", "-d", "--entitlements", ":-", helper]);
  const group = `${sigTeam}.${KEYHELPER_GROUP_SUFFIX}`;
  add("key helper keychain entitlement", ent.out.includes("keychain-access-groups") && ent.out.includes(group), `keychain-access-groups with ${group}`);
  return checks;
}

/**
 * Strings that must never reach a release bundle: the test seams. (`AGETOR_FAKE_KEY_HELPER` also covers `…_DIR`.) The two dictation seams
 * swap the helper binary and the model download host, so a release that held them could be pointed at someone else's code or server.
 */
export const RELEASE_FORBIDDEN_STRINGS = [
  "AGETOR_FAKE_KEY_HELPER",
  "AGETOR_REMOTE_RELAY_URL",
  "AGETOR_REMOTE_PUSH_URL",
  "AGETOR_DICTATION_BIN",
  "AGETOR_DICTATION_MODEL_BASE",
] as const;
/** The helper's inference-failure test seam. A release helper is built with AGETOR_RELEASE_BUILD and holds no trace of it. */
export const DICTATION_HELPER_SEAM = "AGETOR_DICTATION_FAIL_INFERENCE";
/** Emitted by the gateway only when the Companion is compiled in (`src/bun/remote/gateway.ts`, an inline define guard). */
export const COMPANION_MARKER = "agetor-companion-compiled-in";

async function bundleFiles(app: string): Promise<string[]> {
  const files: string[] = [join(app, "Contents/Resources/app/bun/index.js")];
  const daemon = join(app, "Contents/Resources/app/daemon");
  if (existsSync(daemon)) for (const n of await readdir(daemon)) if (n.endsWith(".js")) files.push(join(daemon, n));
  const cli = join(app, "Contents/Resources/app/bin/agetor");
  if (existsSync(cli)) files.push(cli);
  return files;
}

/**
 * The shipped JS holds no test seam and, in a dark release, no Companion: the main bundle, every daemon bundle and the CLI binary (when
 * bundled) contain none of the seam env names, and the companion marker is absent unless this is a Companion build (`companion: true`, from
 * AGETOR_COMPANION_BUILD=1, where it must be present). A missing main bundle is a failure: nothing is assumed.
 */
export async function verifyReleaseBundles(app: string, opts: { companion?: boolean } = {}): Promise<LayoutCheck[]> {
  const checks: LayoutCheck[] = [];
  const add = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail });
  const main = join(app, "Contents/Resources/app/bun/index.js");
  if (!existsSync(main)) {
    add("main bundle exists", false, "Contents/Resources/app/bun/index.js is missing");
    return checks;
  }
  for (const file of await bundleFiles(app)) {
    // The names are part of the report and tests use the macOS bundle layout:
    // keep POSIX separators even when this runs on Windows.
    const rel = file.slice(app.length + 1).split(sep).join("/");
    const text = Buffer.from(await Bun.file(file).arrayBuffer()).toString("latin1");
    const found = RELEASE_FORBIDDEN_STRINGS.filter((s) => text.includes(s));
    add(`no test seam in ${rel}`, found.length === 0, found.length ? `contains ${found.join(", ")}` : "clean");
    const hasMarker = text.includes(COMPANION_MARKER);
    if (rel.endsWith("bun/index.js")) {
      add(opts.companion ? "companion compiled in" : "companion compiled out", hasMarker === (opts.companion === true), hasMarker ? "the marker is present" : "no marker");
    } else if (!opts.companion) {
      add(`no companion in ${rel}`, !hasMarker, hasMarker ? "the marker is present" : "no marker");
    }
  }
  return checks;
}

// --- no tmux, psmux or terminfo in any bundle ----------------------------------------------------------------------------

/** File names that mean a terminal multiplexer shipped: `tmux`, `psmux`, `pmux` (with or without `.exe`), `tmux-*`, `*.terminfo`, ncurses' licence. */
const MULTIPLEXER_FILE = /^(?:(?:tmux|psmux|pmux)(?:\.exe)?|tmux-.*|.*\.terminfo|license-ncurses.*)$/i;

/**
 * The app holds no tmux or psmux binary and no terminfo database: agents run under the agent host, which needs neither. Walks the whole
 * tree under `root` (symlinks are not followed) and fails with the first few offending paths, so a copy step that comes back to
 * electrobun.config.ts, or a vendor folder that reappears, cannot ship unnoticed. A missing `root` fails closed.
 */
export async function verifyNoMultiplexer(root: string): Promise<LayoutCheck[]> {
  const name = "no tmux, psmux or terminfo in the app";
  if (!existsSync(root)) return [{ name, ok: false, detail: `${root} is missing` }];
  const found: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (/^terminfo$/i.test(e.name)) found.push(full.slice(root.length + 1));
        else await walk(full);
      } else if (MULTIPLEXER_FILE.test(e.name)) {
        found.push(full.slice(root.length + 1));
      }
    }
  }
  await walk(root);
  return [{ name, ok: found.length === 0, detail: found.length ? `found ${found.slice(0, 5).join(", ")}${found.length > 5 ? ` and ${found.length - 5} more` : ""}` : "none" }];
}

// --- the agent host's packaging, the patched update script, the Windows Bun -----------------------------------------------

/**
 * The patched Electrobun update script is in this bundled main bundle (`bun/index.js`): it carries the marker the patch adds and not
 * the stock line that waits for any `bun.exe` on the machine (P24). Electrobun's updater is compiled into the main bundle on every
 * platform, so a macOS build proves the patch applied too. A missing bundle fails.
 */
export async function verifyUpdateScriptPatch(mainBundle: string): Promise<LayoutCheck[]> {
  if (!existsSync(mainBundle)) return [{ name: "main bundle exists", ok: false, detail: `${mainBundle} is missing` }];
  const text = await Bun.file(mainBundle).text();
  const patched = text.includes(UPDATE_SCRIPT_MARKER);
  const stock = text.includes(STOCK_BUN_WAIT_LINE);
  return [
    { name: "update script is patched", ok: patched, detail: patched ? `carries ${UPDATE_SCRIPT_MARKER}` : `${UPDATE_SCRIPT_MARKER} is missing: patches/electrobun@*.patch was not applied` },
    { name: "update script falls back when the check cannot run", ok: text.includes(UPDATE_SCRIPT_FALLBACK_LINE), detail: `the line "${UPDATE_SCRIPT_FALLBACK_LINE}" must separate a clean check from one that failed, or the update never waits when PowerShell is blocked` },
    { name: "update script no longer waits for any bun.exe", ok: !stock, detail: stock ? `still contains "${STOCK_BUN_WAIT_LINE}"` : "clean" },
  ];
}

/**
 * Where the built app looks for updates (Resources/version.json `baseUrl`). A stable build must hold the GitHub address: the canary-only
 * override (P24) must never reach a release. Any other channel only has to be an https (or localhost) address.
 */
export async function verifyUpdateAddress(versionJson: string, channel: string): Promise<LayoutCheck[]> {
  if (!existsSync(versionJson)) return [{ name: "version.json exists", ok: false, detail: `${versionJson} is missing` }];
  let baseUrl: unknown;
  try {
    baseUrl = (JSON.parse(await Bun.file(versionJson).text()) as { baseUrl?: unknown }).baseUrl;
  } catch {
    return [{ name: "version.json parses", ok: false, detail: "not valid JSON" }];
  }
  if (channel === "stable") {
    return [{ name: "update address is the release address", ok: baseUrl === DEFAULT_UPDATE_BASE_URL, detail: `baseUrl is ${JSON.stringify(baseUrl)}, a stable build must have ${DEFAULT_UPDATE_BASE_URL}` }];
  }
  const ok = typeof baseUrl === "string" && /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)(:|\/|$))/.test(baseUrl);
  return [{ name: "update address is usable", ok, detail: `baseUrl is ${JSON.stringify(baseUrl)}` }];
}

/** The Companion's key helper in a Windows or Linux app: without it (or, on Linux, without its executable bit) no phone can be paired. */
function pcKeyHelperCheck(resources: string, platform: "win32" | "linux"): LayoutCheck {
  const rel = `app/bin/${keyHelperRelPath(platform)}`;
  const file = join(resources, rel);
  const present = existsSync(file);
  const ok = present && (platform === "win32" || (statSync(file).mode & 0o111) !== 0);
  return { name: "key helper", ok, detail: ok ? `Resources/${rel}` : `Resources/${rel} is ${present ? "not executable" : "missing"}` };
}

/**
 * A built Windows app folder (the one holding bin/ and Resources/): it bundles the Bun the Windows build pins (1.4.5, never older than
 * 1.3.14: P23), carries the patched update script, ships daemon/agent-host.js, holds the right update address and holds no tmux, psmux or terminfo. Never throws: every
 * problem is a failed check.
 */
export async function verifyWindowsApp(app: string, opts: { channel?: string } = {}): Promise<LayoutCheck[]> {
  const checks: LayoutCheck[] = [];
  const add = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail });
  const resources = join(app, "Resources");

  const buildJson = join(resources, "build.json");
  let bunVersion: string | null = null;
  if (existsSync(buildJson)) {
    try {
      const v = (JSON.parse(await Bun.file(buildJson).text()) as { bunVersion?: unknown }).bunVersion;
      bunVersion = typeof v === "string" ? v : null;
    } catch {
      bunVersion = null;
    }
  }
  add("bundled Bun version", bunVersion === WINDOWS_BUN_VERSION, `build.json bunVersion is ${JSON.stringify(bunVersion)}, expected ${WINDOWS_BUN_VERSION}`);
  add("bundled Bun is not older than the minimum", bunVersion !== null && compareVersions(bunVersion, MIN_WINDOWS_BUN_VERSION) >= 0, `minimum ${MIN_WINDOWS_BUN_VERSION}`);
  add("bundled bun.exe exists", existsSync(join(app, "bin", "bun.exe")), "bin/bun.exe");

  checks.push(...(await verifyUpdateScriptPatch(join(resources, "app", "bun", "index.js"))));
  const host = join(resources, "app", "daemon", "agent-host.js");
  add("daemon agent-host.js", existsSync(host), existsSync(host) ? "Resources/app/daemon/agent-host.js" : "Resources/app/daemon/agent-host.js is missing");
  checks.push(pcKeyHelperCheck(resources, "win32"));
  checks.push(...(await verifyUpdateAddress(join(resources, "version.json"), opts.channel ?? "stable")));
  checks.push(...(await verifyNoMultiplexer(app)));
  return checks;
}

/**
 * A built Linux app folder (the one holding bin/ and Resources/, unpacked from the updater bundle
 * `<channel>-linux-<arch>-Agetor.tar.zst`): the launcher, Electrobun's Bun and its GTK native wrapper, the patched update script,
 * the daemon bundles and the core worker, the webview, the right update address, and no tmux, psmux or terminfo. Never throws:
 * every problem is a failed check. docs/architecture/linux.md.
 */
export async function verifyLinuxApp(app: string, opts: { channel?: string } = {}): Promise<LayoutCheck[]> {
  const checks: LayoutCheck[] = [];
  const add = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail });
  const resources = join(app, "Resources");
  for (const rel of ["bin/launcher", "bin/bun", "bin/libNativeWrapper.so"]) {
    const present = existsSync(join(app, rel));
    add(`app ${rel}`, present, present ? rel : `${rel} is missing`);
  }
  checks.push(...(await verifyUpdateScriptPatch(join(resources, "app", "bun", "index.js"))));
  for (const rel of [
    "app/daemon/agent-host.js",
    "app/daemon/headless.js",
    "app/daemon/login-daemon.js",
    "app/daemon/core-worker.js",
    "app/bun/core-worker.js",
    "app/views/mainview/index.html",
  ]) {
    const present = existsSync(join(resources, rel));
    add(`Resources/${rel}`, present, present ? "present" : `Resources/${rel} is missing`);
  }
  checks.push(pcKeyHelperCheck(resources, "linux"));
  checks.push(...(await verifyUpdateAddress(join(resources, "version.json"), opts.channel ?? "stable")));
  checks.push(...(await verifyNoMultiplexer(app)));
  return checks;
}

/**
 * Unpack a Linux updater bundle (`*.tar.zst`) into a temporary folder and return the app folder inside it: the bundle holds one
 * top-level folder, the app. The caller removes `root` once this returns; a failed extraction removes it itself.
 */
export async function extractLinuxBundle(bundle: string): Promise<{ root: string; app: string }> {
  const root = await mkdtemp(join(tmpdir(), "agt-verify-linux-"));
  try {
    const tarPath = join(root, "app.tar");
    await Bun.write(tarPath, Bun.zstdDecompressSync(await Bun.file(bundle).bytes()));
    const out = join(root, "out");
    await mkdir(out);
    const proc = Bun.spawn(["tar", "-xf", tarPath, "-C", out], { stdout: "ignore", stderr: "pipe" });
    const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) throw new Error(`tar exited ${code}: ${err.trim()}`);
    const tops = await readdir(out);
    if (tops.length !== 1) throw new Error(`expected one folder in the bundle, found ${tops.join(", ") || "nothing"}`);
    return { root, app: join(out, tops[0]!) };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

// --- the dictation helper ------------------------------------------------------------------------------------------------

/** Where the dictation files land in the inner bundle: Resources/app/bin, copied from vendor/dictation (electrobun.config.ts build.copy). */
const DICTATION_BIN_REL = "Contents/Resources/app/bin/agetor-dictation";
const DICTATION_VAD_REL = "Contents/Resources/app/bin/silero-vad.bin";
const DICTATION_LICENSES_REL = "Contents/Resources/app/bin/LICENSES.txt";
/** Silero VAD v6.2.0 (`models/for-tests-silero-v6.2.0-ggml.bin` in whisper.cpp v1.9.6, 885098 bytes). docs/plans/agetor-whisper.md §2.3. */
export const DICTATION_VAD_SHA256 = "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987";
/** Entitlement that lets the webview ask for the microphone. It must be the boolean true, never a string. */
export const DICTATION_ENTITLEMENT = "com.apple.security.device.audio-input";
/** The helper must run on every macOS the app runs on. */
export const DICTATION_HELPER_MAX_MIN_OS = DICTATION_MIN_OS;
/** Build-machine path prefixes that must not appear in the helper (whisper.cpp and cmake embed them unless told not to). */
export const BUILD_PATH_MARKERS = ["/Users/", "/private/"] as const;
const LOGIN_ITEM_REL = "Contents/MacOS/agetor-login-item";

/** Whether an entitlements plist (`codesign -d --entitlements :-`) holds `key` as the boolean true. A string, false or absent key is no. */
export function entitlementIsBooleanTrue(entitlementsXml: string, key: string): boolean {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`<key>${escaped}</key>\\s*<true\\s*/>`).test(entitlementsXml);
}

/** The minimum macOS version in `otool -l` output (LC_BUILD_VERSION `minos`, or the older LC_VERSION_MIN_MACOSX `version`), or null. */
export function parseMinOs(otoolOutput: string): string | null {
  return (
    /LC_BUILD_VERSION[\s\S]*?\bminos\s+(\d+(?:\.\d+){0,2})/.exec(otoolOutput)?.[1] ??
    /LC_VERSION_MIN_MACOSX[\s\S]*?\bversion\s+(\d+(?:\.\d+){0,2})/.exec(otoolOutput)?.[1] ??
    null
  );
}

/** `actual <= max`, comparing dotted numbers part by part (14 == 14.0, 13.3.1 < 14.0). An absent or unparseable version is false. */
export function minOsAtMost(actual: string | null, max: string): boolean {
  if (actual === null || !/^\d+(\.\d+){0,2}$/.test(actual) || !/^\d+(\.\d+){0,2}$/.test(max)) return false;
  const a = actual.split(".").map(Number);
  const m = max.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (a[i] ?? 0) - (m[i] ?? 0);
    if (d !== 0) return d < 0;
  }
  return true;
}

/** The build-machine path markers found in a binary's bytes, read as latin1 (so every byte maps to one character). */
export function findBuildPaths(binaryLatin1: string): string[] {
  return BUILD_PATH_MARKERS.filter((m) => binaryLatin1.includes(m));
}

/** The two Info.plist rules for one bundle (`label` names it): our permission text, exactly, and LSMinimumSystemVersion. Pure. */
export function checkDictationPlist(label: string, values: PlistValues): LayoutCheck[] {
  return [
    {
      name: `${label} microphone usage text`,
      ok: values.usageText === DICTATION_USAGE_TEXT,
      detail: values.usageText === DICTATION_USAGE_TEXT ? USAGE_KEY : `${USAGE_KEY} is ${JSON.stringify(values.usageText)}`,
    },
    {
      name: `${label} minimum macOS version`,
      ok: values.minOS === DICTATION_MIN_OS,
      detail: values.minOS === DICTATION_MIN_OS ? `${MIN_OS_KEY}=${DICTATION_MIN_OS}` : `${MIN_OS_KEY} is ${JSON.stringify(values.minOS)}, expected ${DICTATION_MIN_OS}`,
    },
  ];
}

/** The microphone entitlement rule for one signed object (`label` names it). `entitlementsXml` null means the entitlements could not be read. Pure. */
export function checkDictationEntitlement(label: string, entitlementsXml: string | null): LayoutCheck {
  const ok = entitlementsXml !== null && entitlementIsBooleanTrue(entitlementsXml, DICTATION_ENTITLEMENT);
  return {
    name: `${label} microphone entitlement`,
    ok,
    detail: ok ? `${DICTATION_ENTITLEMENT} is the boolean true` : `${DICTATION_ENTITLEMENT} is not the boolean true${entitlementsXml === null ? " (entitlements unreadable)" : ""}`,
  };
}

async function readEntitlements(run: RunFn, target: string): Promise<string | null> {
  const ent = await run(["codesign", "-d", "--entitlements", ":-", target]);
  return ent.code === 0 ? ent.out : null;
}

/** The two Info.plist values of a bundle, or an error text when the plist is missing or unreadable. */
function readBundlePlist(read: (plist: string) => PlistValues, app: string): PlistValues | string {
  try {
    return read(join(app, "Contents", "Info.plist"));
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function plistChecks(label: string, read: (plist: string) => PlistValues, app: string): LayoutCheck[] {
  const values = readBundlePlist(read, app);
  if (typeof values === "string") return [{ name: `${label} Info.plist`, ok: false, detail: values }];
  return checkDictationPlist(label, values);
}

export interface DictationDeps {
  run?: RunFn;
  /** Reads the two Info.plist values; defaults to plutil (macOS). */
  readPlist?: (plist: string) => PlistValues;
}

/**
 * The dictation helper's packaging in one built INNER .app: the helper, the voice-activity model (SHA-256 pinned) and the licences in
 * Contents/Resources/app/bin; the helper signed by the release team with the hardened runtime and a timestamp, built for arm64 and
 * macOS 14.0 or older, with no build-machine path in it; the microphone entitlement (the boolean true) on the app and on the login-item
 * helper (every Mach-O in Contents/MacOS gets the app's entitlements); and the inner Info.plist's permission text and minimum OS. Fails
 * closed: a missing file or an unreadable signature is a failed check. `run` and `readPlist` are injectable so tests need no signed bundle.
 */
export async function verifyDictationLayout(app: string, deps: DictationDeps = {}): Promise<LayoutCheck[]> {
  const run = deps.run ?? runCode;
  const checks: LayoutCheck[] = [];
  const add = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail });

  const helper = join(app, DICTATION_BIN_REL);
  if (!existsSync(helper)) {
    add("dictation helper exists", false, `${DICTATION_BIN_REL} is missing`);
  } else {
    add("dictation helper exists", true, DICTATION_BIN_REL);
    const verify = await run(["codesign", "--verify", "--strict", "--verbose=2", helper]);
    add("dictation helper signature valid", verify.code === 0, verify.code === 0 ? "codesign --verify --strict" : verify.out);
    const sig = await run(["codesign", "-dvv", helper]);
    if (sig.code !== 0) {
      add("dictation helper signed", false, "codesign -dvv failed: the helper is not signed");
    } else {
      const authority = sig.out.match(/Authority=(.+)/)?.[1] ?? "(none)";
      add("dictation helper Developer ID", authority.startsWith("Developer ID Application"), `Authority=${authority}`);
      add("dictation helper hardened runtime", /flags=[^\s]*runtime/.test(sig.out), sig.out.match(/flags=\S+/)?.[0] ?? "no flags");
      add("dictation helper timestamp", /^Timestamp=/m.test(sig.out), /^Timestamp=/m.test(sig.out) ? "secure timestamp" : "no secure timestamp");
      const team = sig.out.match(/TeamIdentifier=(.+)/)?.[1] ?? "(none)";
      add("dictation helper team", team === TEAM_ID, `TeamIdentifier=${team}, expected ${TEAM_ID}`);
    }
    const archs = await run(["lipo", "-archs", helper]);
    add("dictation helper architecture", archs.code === 0 && archs.out.trim() === "arm64", archs.code === 0 ? `lipo -archs: ${archs.out.trim()}, expected arm64` : archs.out);
    const load = await run(["otool", "-l", helper]);
    const minos = load.code === 0 ? parseMinOs(load.out) : null;
    add("dictation helper minimum macOS", minOsAtMost(minos, DICTATION_HELPER_MAX_MIN_OS), `minos ${minos ?? "(unreadable)"}, must be ${DICTATION_HELPER_MAX_MIN_OS} or older`);
    const found = findBuildPaths(Buffer.from(await Bun.file(helper).arrayBuffer()).toString("latin1"));
    add("dictation helper holds no build path", found.length === 0, found.length ? `contains ${found.join(", ")}` : "clean");
    // The helper's own test seam (native/dictation/main.cpp) is compiled out of a release build: its name must not be in the binary.
    const seam = Buffer.from(await Bun.file(helper).arrayBuffer()).toString("latin1").includes(DICTATION_HELPER_SEAM);
    add("dictation helper holds no test seam", !seam, seam ? `contains ${DICTATION_HELPER_SEAM}` : "clean");
  }

  const vad = join(app, DICTATION_VAD_REL);
  if (!existsSync(vad)) {
    add("dictation VAD model", false, `${DICTATION_VAD_REL} is missing`);
  } else {
    const sha = createHash("sha256").update(new Uint8Array(await Bun.file(vad).arrayBuffer())).digest("hex");
    add("dictation VAD model SHA-256", sha === DICTATION_VAD_SHA256, sha === DICTATION_VAD_SHA256 ? sha : `${sha}, expected ${DICTATION_VAD_SHA256}`);
  }
  const licences = join(app, DICTATION_LICENSES_REL);
  add("dictation licences", existsSync(licences) && (await stat(licences)).size > 0, existsSync(licences) ? DICTATION_LICENSES_REL : `${DICTATION_LICENSES_REL} is missing`);

  checks.push(checkDictationEntitlement("app", await readEntitlements(run, app)));
  const loginItem = join(app, LOGIN_ITEM_REL);
  if (!existsSync(loginItem)) add("login-item microphone entitlement", false, `${LOGIN_ITEM_REL} is missing`);
  else checks.push(checkDictationEntitlement("login-item", await readEntitlements(run, loginItem)));

  checks.push(...plistChecks("inner", deps.readPlist ?? readPlistValues, app));
  return checks;
}

/** The dictation rules that apply to the WRAPPER .app (the one in build/): its own entitlements and Info.plist, written apart from the inner bundle's. */
export async function verifyDictationWrapper(wrapper: string, deps: DictationDeps = {}): Promise<LayoutCheck[]> {
  const run = deps.run ?? runCode;
  return [checkDictationEntitlement("wrapper", await readEntitlements(run, wrapper)), ...plistChecks("wrapper", deps.readPlist ?? readPlistValues, wrapper)];
}

function printChecks(checks: LayoutCheck[], indent: string): boolean {
  let allOk = true;
  for (const c of checks) {
    if (!c.ok) allOk = false;
    console.log(`${indent}${c.ok ? "✓" : "✗"} ${c.name}${c.detail ? ` — ${c.detail}` : ""}`);
  }
  return allOk;
}

/**
 * Unpacks the inner bundle from the wrapper app's Resources/<hash>.tar.zst
 * into a fresh temp dir and returns the .app inside it. Caller removes `root`.
 */
export async function extractInnerApp(wrapper: string): Promise<{ root: string; app: string }> {
  const resources = join(wrapper, "Contents", "Resources");
  const archives = (await readdir(resources)).filter((n) => n.endsWith(".tar.zst"));
  if (archives.length !== 1) {
    fail(`expected exactly one .tar.zst in ${resources}, found ${archives.length}`);
  }
  const root = await mkdtemp(join(tmpdir(), "agetor-verify-release-"));
  const tarPath = join(root, "inner.tar");
  const compressed = new Uint8Array(await Bun.file(join(resources, archives[0]!)).arrayBuffer());
  await writeFile(tarPath, Bun.zstdDecompressSync(compressed));
  const extractDir = join(root, "inner");
  await mkdir(extractDir);
  const tar = await runCode(["tar", "-xf", tarPath, "-C", extractDir]);
  if (tar.code !== 0) fail(`tar -x of ${archives[0]} failed:\n${tar.out}`);
  await rm(tarPath, { force: true });
  const apps = (await readdir(extractDir)).filter((n) => n.endsWith(".app"));
  if (apps.length !== 1) fail(`expected one .app inside ${archives[0]}, found ${apps.length}`);
  return { root, app: join(extractDir, apps[0]!) };
}

async function verifyArtifacts() {
  const entries = await readdir("artifacts").catch(() => null);
  if (!entries) fail("artifacts/ folder is missing — did the build run?");
  const dmgs = entries!.filter((n) => n.endsWith(".dmg")).sort();
  if (dmgs.length === 0) fail("no .dmg files found in artifacts/");

  const buildDir = "build";
  const buildEntries = await readdir(buildDir).catch(() => [] as string[]);

  const version = (await Bun.file("package.json").json()).version as string;

  console.log("verifying signed release artifacts…\n");

  const summary: { dmg: string; arch: string; size: number; sha: string }[] = [];

  for (const dmgName of dmgs) {
    const dmg = join("artifacts", dmgName);
    // Try to locate matching .app for codesign + spctl checks. Filename pattern:
    // Agetor-<arch>.dmg ↔ build/<env>-macos-<arch>/Agetor.app
    const archMatch = dmgName.match(/-(arm64|x64)\.dmg$/);
    if (!archMatch) fail(`cannot parse arch from ${dmgName}`);
    const arch = archMatch[1] as string;
    const buildSubdir = buildEntries.find((d) => d.endsWith(`-macos-${arch}`));
    if (!buildSubdir) fail(`no build/<env>-macos-${arch} directory for ${dmgName}`);
    const app = join(buildDir, buildSubdir, `${APP_NAME}.app`);
    if (!existsSync(app)) fail(`expected ${app} but it's missing`);

    console.log(`  ${dmgName}`);

    const codesign = await run(["codesign", "--verify", "--deep", "--strict", "--verbose=2", app]);
    if (!codesign.includes("satisfies its Designated Requirement")) {
      fail(`codesign check did not pass:\n${codesign}`);
    }
    console.log("    codesign:  app satisfies its Designated Requirement");

    // The nested binaries we ship under Contents/Resources/app/bin/ (AgetorNotifier.app,
    // AgetorKeyHelper.app, disclaim, AgetorGit.app) are NOT signed by electrobun — its
    // codesign pass covers Frameworks, Contents/MacOS/**, Resources/app/bun/
    // *.node, the launcher and the outer bundle, without --deep. They must
    // therefore be Developer ID + hardened runtime + secure timestamp before the
    // build, or notarization fails against those paths.
    //
    // This used to walk Contents/Resources/app/bin/ in the built .app, which
    // could never fire: by this point electrobun has packed the whole
    // Resources/app tree into a .tar.zst (read at runtime via libasar), so the
    // directory doesn't exist and existsSync() skipped the check silently —
    // which is exactly how an ad-hoc-signed disclaim reached Apple. Verify
    // vendor/ instead: the same bytes, still on disk, shared with the pre-build
    // gate (`bun run verify:vendor`) so the two can't drift.
    const vendor = await verifyVendorSigning({ requireDeveloperId: true });
    if (vendor.problems.length) {
      fail(`vendored binaries are not notarization-ready:\n   • ${vendor.problems.join("\n   • ")}`);
    }
    console.log(
      `    nested:    ${vendor.checked} vendored binar(y/ies) signed by Developer ID (runtime + timestamp)`,
    );

    // Background host packaging lives in the inner bundle, packed inside the
    // wrapper's tar.zst — extract it, check, and always clean up.
    const inner = await extractInnerApp(app);
    try {
      console.log("    background host (inner bundle):");
      const checks = await verifyBackgroundLayout(inner.app);
      if (!printChecks(checks, "      ")) {
        const bad = checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail ?? ""}`);
        fail(`background host packaging is wrong:\n   • ${bad.join("\n   • ")}`);
      }
    } finally {
      await rm(inner.root, { recursive: true, force: true });
    }

    // The key helper's packaging and the dark-release check: same inner bundle.
    const inner2 = await extractInnerApp(app);
    try {
      console.log("    key helper (inner bundle):");
      const helperChecks = await verifyKeyHelperLayout(inner2.app);
      const bundleChecks = await verifyReleaseBundles(inner2.app, { companion: process.env.AGETOR_COMPANION_BUILD === "1" });
      if (process.env.AGETOR_COMPANION_BUILD === "1") {
        const keys = ADDRESS_FILES.production.publicKeys.length;
        bundleChecks.push({ name: "the keys of the address file are built in", ok: keys >= 2, detail: `${keys} of 2 in src/bun/remote/address-keys.ts` });
      }
      const ok = printChecks(helperChecks, "      ") && printChecks(bundleChecks, "      ");
      if (!ok) {
        const bad = [...helperChecks, ...bundleChecks].filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail ?? ""}`);
        fail(`the Companion packaging is wrong:\n   • ${bad.join("\n   • ")}`);
      }
    } finally {
      await rm(inner2.root, { recursive: true, force: true });
    }

    // The agent host's packaging and the update script / address (T13): same inner bundle.
    const inner3 = await extractInnerApp(app);
    try {
      console.log("    agent host and update (inner bundle):");
      const channel = buildSubdir.replace(/-macos-.*$/, "");
      const resourcesDir = join(inner3.app, "Contents/Resources");
      const hostChecks = [
        ...(await verifyUpdateScriptPatch(join(resourcesDir, "app/bun/index.js"))),
        ...(await verifyUpdateAddress(join(resourcesDir, "version.json"), channel)),
        ...(await verifyNoMultiplexer(inner3.app)),
      ];
      if (!printChecks(hostChecks, "      ")) {
        const bad = hostChecks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail ?? ""}`);
        fail(`the update packaging is wrong:\n   • ${bad.join("\n   • ")}`);
      }
    } finally {
      await rm(inner3.root, { recursive: true, force: true });
    }

    // The dictation helper, the microphone entitlement and the two Info.plists: the inner bundle again, then the wrapper.
    const inner4 = await extractInnerApp(app);
    try {
      console.log("    dictation (inner bundle and wrapper):");
      const dictationChecks = [...(await verifyDictationLayout(inner4.app)), ...(await verifyDictationWrapper(app))];
      if (!printChecks(dictationChecks, "      ")) {
        const bad = dictationChecks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail ?? ""}`);
        fail(`the dictation packaging is wrong:\n   • ${bad.join("\n   • ")}`);
      }
    } finally {
      await rm(inner4.root, { recursive: true, force: true });
    }

    const spctl = await run(["spctl", "--assess", "--type", "execute", "-vv", app]);
    if (!spctl.includes("accepted") || !spctl.includes("Notarized Developer ID")) {
      fail(`Gatekeeper did not accept the app:\n${spctl}`);
    }
    console.log("    spctl:     accepted (Notarized Developer ID)");

    const stapler = await run(["xcrun", "stapler", "validate", dmg]);
    if (!stapler.includes("The validate action worked")) {
      fail(`stapler validation failed:\n${stapler}`);
    }
    console.log("    stapler:   ticket valid on DMG");

    const sha = (await run(["shasum", "-a", "256", dmg])).split(/\s+/)[0] ?? "";
    const size = (await stat(dmg)).size;
    summary.push({ dmg, arch, size, sha });
  }

  console.log(`\n✓ release artifacts ready (version ${version})`);
  for (const s of summary) {
    const mb = (s.size / (1024 * 1024)).toFixed(1);
    console.log(`  ${s.dmg}`);
    console.log(`    arch:   ${s.arch}`);
    console.log(`    size:   ${mb} MB`);
    console.log(`    sha256: ${s.sha}`);
  }
}

if (import.meta.main) {
  const layoutIdx = process.argv.indexOf("--layout");
  if (layoutIdx !== -1) {
    const target = process.argv[layoutIdx + 1];
    if (!target || !existsSync(target)) fail("usage: bun scripts/verify-release.ts --layout <path to .app>");
    console.log(`background host layout of ${target}:`);
    process.exit(printChecks(await verifyBackgroundLayout(target), "  ") ? 0 : 1);
  }
  const winIdx = process.argv.indexOf("--windows-layout");
  if (winIdx !== -1) {
    const target = process.argv[winIdx + 1];
    if (!target || !existsSync(target)) fail("usage: bun scripts/verify-release.ts --windows-layout <path to the app folder> [--channel stable|canary]");
    const channelIdx = process.argv.indexOf("--channel");
    console.log(`Windows app layout of ${target}:`);
    process.exit(printChecks(await verifyWindowsApp(target, { channel: channelIdx !== -1 ? process.argv[channelIdx + 1] : "stable" }), "  ") ? 0 : 1);
  }
  const linuxIdx = process.argv.indexOf("--linux-bundle");
  if (linuxIdx !== -1) {
    const target = process.argv[linuxIdx + 1];
    if (!target || !existsSync(target)) fail("usage: bun scripts/verify-release.ts --linux-bundle <path to *-linux-*-Agetor.tar.zst> [--channel stable|canary]");
    const channelIdx = process.argv.indexOf("--channel");
    const { root, app } = await extractLinuxBundle(target);
    try {
      console.log(`Linux app layout of ${target}:`);
      const ok = printChecks(await verifyLinuxApp(app, { channel: channelIdx !== -1 ? process.argv[channelIdx + 1] : "stable" }), "  ");
      process.exitCode = ok ? 0 : 1;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    process.exit();
  }
  await verifyArtifacts();
}
