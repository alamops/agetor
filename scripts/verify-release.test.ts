import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_UPDATE_BASE_URL, STOCK_BUN_WAIT_LINE, UPDATE_SCRIPT_FALLBACK_LINE, UPDATE_SCRIPT_MARKER, WINDOWS_BUN_VERSION } from "./build-channel.ts";
import { DICTATION_MIN_OS, DICTATION_USAGE_TEXT, patchInfoPlist, type PlistValues } from "./patch-dictation-plist.ts";
import {
  BUILD_PATH_MARKERS,
  COMPANION_MARKER,
  DICTATION_ENTITLEMENT,
  DICTATION_HELPER_MAX_MIN_OS,
  DICTATION_VAD_SHA256,
  RELEASE_FORBIDDEN_STRINGS,
  checkDictationEntitlement,
  checkDictationPlist,
  entitlementIsBooleanTrue,
  findBuildPaths,
  minOsAtMost,
  parseMinOs,
  profileTeamId,
  verifyBackgroundLayout,
  verifyDictationLayout,
  verifyDictationWrapper,
  verifyKeyHelperLayout,
  verifyNoMultiplexer,
  verifyReleaseBundles,
  verifyUpdateAddress,
  verifyUpdateScriptPatch,
  verifyLinuxApp,
  verifyWindowsApp,
} from "./verify-release.ts";
import { checkKeyHelperSigning, shouldSkipKeyHelper } from "./verify-vendor-signing.ts";

const TEAM = "ZQG3522LY7"; // the release team (verify-release.ts TEAM_ID)
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

/** A hand-assembled inner .app. */
function tree(opts: { helper?: "bin" | "macos" | "none"; profile?: boolean; main?: string | null; daemon?: Record<string, string>; cli?: string } = {}): string {
  const root = mkdtempSync(join(tmpdir(), "agt-verify-release-"));
  roots.push(root);
  const app = join(root, "Agetor.app");
  const helperDir = opts.helper === "macos" ? join(app, "Contents/MacOS/AgetorKeyHelper.app") : join(app, "Contents/Resources/app/bin/AgetorKeyHelper.app");
  if (opts.helper !== "none") {
    mkdirSync(join(helperDir, "Contents"), { recursive: true });
    if (opts.profile !== false) writeFileSync(join(helperDir, "Contents/embedded.provisionprofile"), "profile");
  }
  mkdirSync(join(app, "Contents/Resources/app/bun"), { recursive: true });
  if (opts.main !== null) writeFileSync(join(app, "Contents/Resources/app/bun/index.js"), opts.main ?? "console.log('hi');");
  if (opts.daemon) {
    mkdirSync(join(app, "Contents/Resources/app/daemon"), { recursive: true });
    for (const [n, c] of Object.entries(opts.daemon)) writeFileSync(join(app, "Contents/Resources/app/daemon", n), c);
  }
  if (opts.cli !== undefined) writeFileSync(join(app, "Contents/Resources/app/bin/agetor"), opts.cli);
  return app;
}

const CERT = "signing certificate";
const PROFILE_PLIST = (team: string, cert = CERT) => `<plist><dict><key>DeveloperCertificates</key><array><data>${btoa(cert)}</data></array><key>Entitlements</key><dict>
<key>com.apple.application-identifier</key><string>${team}.dev.agetor.mac.keyhelper</string><key>keychain-access-groups</key><array><string>${team}.*</string></array></dict>
<key>ProvisionsAllDevices</key><true/><key>TeamIdentifier</key>\n<array>\n<string>${team}</string>\n</array></dict></plist>`;

/** A scripted `run`: codesign and security answers a correct build would give. */
function runner(over: { verifyOk?: boolean; sigTeam?: string; profileTeam?: string; entitlements?: string; profileUnreadable?: boolean; profileCert?: string } = {}) {
  const sigTeam = over.sigTeam ?? TEAM;
  return async (cmd: string[]): Promise<{ code: number; out: string }> => {
    if (cmd[0] === "codesign" && cmd.includes("--verify")) return over.verifyOk === false ? { code: 1, out: "invalid signature" } : { code: 0, out: "valid on disk" };
    if (cmd[0] === "codesign" && cmd.includes("-dvv")) return { code: 0, out: `Authority=Developer ID Application: Someone (${sigTeam})\nTeamIdentifier=${sigTeam}\nflags=0x10000(runtime)` };
    if (cmd[0] === "codesign" && cmd.includes("--entitlements")) return { code: 0, out: over.entitlements ?? `<dict><key>keychain-access-groups</key><array><string>${sigTeam}.dev.agetor.mac.keyhelper</string></array></dict>` };
    const extract = cmd.find((a) => a.startsWith("--extract-certificates="));
    if (extract) {
      writeFileSync(`${extract.slice("--extract-certificates=".length)}0`, CERT);
      return { code: 0, out: "" };
    }
    if (cmd[0] === "security") return over.profileUnreadable ? { code: 1, out: "no" } : { code: 0, out: PROFILE_PLIST(over.profileTeam ?? sigTeam, over.profileCert) };
    return { code: 127, out: "unexpected command" };
  };
}

const failed = (checks: Array<{ name: string; ok: boolean }>) => checks.filter((c) => !c.ok).map((c) => c.name);

describe("verifyKeyHelperLayout", () => {
  test("a correct bundle passes every check", async () => {
    const checks = await verifyKeyHelperLayout(tree(), { run: runner() });
    expect(failed(checks)).toEqual([]);
    expect(checks.map((c) => c.name)).toEqual(expect.arrayContaining(["key helper exists", "key helper signature valid", "key helper profile embedded", "key helper team matches its profile", "key helper keychain entitlement"]));
  });

  test("a helper under Contents/MacOS fails (and a helper nowhere fails)", async () => {
    expect(failed(await verifyKeyHelperLayout(tree({ helper: "macos" }), { run: runner() }))).toEqual(expect.arrayContaining(["key helper not in Contents/MacOS", "key helper exists"]));
    expect(failed(await verifyKeyHelperLayout(tree({ helper: "none" }), { run: runner() }))).toContain("key helper exists");
  });

  test("no embedded profile fails closed", async () => {
    expect(failed(await verifyKeyHelperLayout(tree({ profile: false }), { run: runner() }))).toContain("key helper profile embedded");
  });

  test("a signature that does not verify fails", async () => {
    expect(failed(await verifyKeyHelperLayout(tree(), { run: runner({ verifyOk: false }) }))).toContain("key helper signature valid");
  });

  test("a profile for another team, or one that cannot be read, fails", async () => {
    expect(failed(await verifyKeyHelperLayout(tree(), { run: runner({ profileTeam: "AAAAAAAAAA" }) }))).toContain("key helper team matches its profile");
    expect(failed(await verifyKeyHelperLayout(tree(), { run: runner({ profileUnreadable: true }) }))).toContain("key helper team matches its profile");
  });

  test("a profile for another certificate fails, because macOS would kill the helper as it starts", async () => {
    expect(failed(await verifyKeyHelperLayout(tree(), { run: runner({ profileCert: "another certificate" }) }))).toEqual(["key helper starts with its profile"]);
  });

  test("a different release team, or no keychain entitlement for the team's group, fails", async () => {
    expect(failed(await verifyKeyHelperLayout(tree(), { run: runner({ sigTeam: "AAAAAAAAAA" }) }))).toContain("key helper team is the release team");
    expect(failed(await verifyKeyHelperLayout(tree(), { run: runner({ entitlements: "<dict></dict>" }) }))).toContain("key helper keychain entitlement");
    expect(failed(await verifyKeyHelperLayout(tree(), { run: runner({ entitlements: "<dict><key>keychain-access-groups</key><array><string>OTHER.group</string></array></dict>" }) }))).toContain("key helper keychain entitlement");
  });
});

describe("verifyReleaseBundles", () => {
  test("a clean dark release passes: no seam, no companion marker", async () => {
    const checks = await verifyReleaseBundles(tree({ daemon: { "headless.js": "x", "login-daemon.js": "y" }, cli: "z" }));
    expect(failed(checks)).toEqual([]);
    expect(checks.some((c) => c.name === "companion compiled out")).toBe(true);
    expect(checks.filter((c) => c.name.startsWith("no test seam in")).length).toBe(4); // main, two daemons, the CLI
  });

  test("each seam name in any shipped file fails, and names the file", async () => {
    for (const seam of RELEASE_FORBIDDEN_STRINGS) {
      expect(failed(await verifyReleaseBundles(tree({ main: `if (env.${seam}) {}` })))).toEqual(["no test seam in Contents/Resources/app/bun/index.js"]);
      expect(failed(await verifyReleaseBundles(tree({ daemon: { "headless.js": `x ${seam} y` } })))).toEqual(["no test seam in Contents/Resources/app/daemon/headless.js"]);
    }
    expect(failed(await verifyReleaseBundles(tree({ cli: "AGETOR_FAKE_KEY_HELPER_DIR" })))).toEqual(["no test seam in Contents/Resources/app/bin/agetor"]);
  });

  test("the companion marker in a dark release fails (main bundle and daemon bundles)", async () => {
    expect(failed(await verifyReleaseBundles(tree({ main: `log("${COMPANION_MARKER}")` })))).toEqual(["companion compiled out"]);
    expect(failed(await verifyReleaseBundles(tree({ daemon: { "headless.js": COMPANION_MARKER } })))).toEqual(["no companion in Contents/Resources/app/daemon/headless.js"]);
  });

  test("a Companion build must carry the marker, and still no seam", async () => {
    expect(failed(await verifyReleaseBundles(tree({ main: `log("${COMPANION_MARKER}")` }), { companion: true }))).toEqual([]);
    expect(failed(await verifyReleaseBundles(tree(), { companion: true }))).toEqual(["companion compiled in"]);
    expect(failed(await verifyReleaseBundles(tree({ main: `${COMPANION_MARKER} AGETOR_REMOTE_PUSH_URL` }), { companion: true }))).toEqual(["no test seam in Contents/Resources/app/bun/index.js"]);
  });

  test("a missing main bundle fails closed", async () => {
    expect(failed(await verifyReleaseBundles(tree({ main: null })))).toEqual(["main bundle exists"]);
  });
});

describe("the vendored helper's signing rules", () => {
  const good = { authority: "Developer ID Application: A (T)", notifierAuthority: "Developer ID Application: A (T)", hasProfile: true, entitlements: "<key>keychain-access-groups</key>" };
  test("same identity as the notifier, a profile and the keychain entitlement pass", () => {
    expect(checkKeyHelperSigning(good)).toEqual([]);
    expect(checkKeyHelperSigning({ ...good, notifierAuthority: null })).toEqual([]);
  });
  test("each missing piece is its own problem", () => {
    expect(checkKeyHelperSigning({ ...good, authority: "Developer ID Application: B (U)" })[0]).toContain("one identity must sign both");
    expect(checkKeyHelperSigning({ ...good, hasProfile: false })[0]).toContain("embedded.provisionprofile");
    expect(checkKeyHelperSigning({ ...good, entitlements: "" })[0]).toContain("keychain-access-groups");
    expect(checkKeyHelperSigning({ authority: "x", notifierAuthority: "y", hasProfile: false, entitlements: "" })).toHaveLength(3);
  });
});

describe("profileTeamId", () => {
  test("reads the team from a decoded profile, and nothing from garbage", () => {
    expect(profileTeamId(PROFILE_PLIST("ABCDE12345"))).toBe("ABCDE12345");
    expect(profileTeamId("garbage")).toBeNull();
    expect(profileTeamId(PROFILE_PLIST("short"))).toBeNull();
  });
});

describe("M3: a Developer ID without a key-helper profile is a local build", () => {
  test("the helper's signing checks are skipped only for a local build with an ad-hoc helper", () => {
    expect(shouldSkipKeyHelper({ requireDeveloperId: false, helperHasProfile: false })).toBe(true);
    expect(shouldSkipKeyHelper({ requireDeveloperId: false, helperHasProfile: true })).toBe(false);
    // a release never skips it
    expect(shouldSkipKeyHelper({ requireDeveloperId: true, helperHasProfile: false })).toBe(false);
    expect(shouldSkipKeyHelper({ requireDeveloperId: true, helperHasProfile: true })).toBe(false);
  });
});

const PATCHED_INDEX = `const script = \`@echo off\n:: ${UPDATE_SCRIPT_MARKER}\npowershell ...\n${UPDATE_SCRIPT_FALLBACK_LINE}\``;
const STOCK_INDEX = `const script = \`@echo off\ntasklist /FI "${STOCK_BUN_WAIT_LINE}" 2>NUL | find /I /N "bun.exe">NUL\``;

describe("verifyUpdateScriptPatch (P24)", () => {
  function bundle(text: string | null): string {
    const root = mkdtempSync(join(tmpdir(), "agt-verify-patch-"));
    roots.push(root);
    const file = join(root, "index.js");
    if (text !== null) writeFileSync(file, text);
    return file;
  }

  test("a bundle with the patched script and without the stock wait passes", async () => {
    expect(failed(await verifyUpdateScriptPatch(bundle(PATCHED_INDEX)))).toEqual([]);
  });

  test("Electrobun's stock script (the patch was not applied) fails both checks", async () => {
    expect(failed(await verifyUpdateScriptPatch(bundle(STOCK_INDEX)))).toEqual(["update script is patched", "update script falls back when the check cannot run", "update script no longer waits for any bun.exe"]);
  });

  test("a patched script without the fallback (a wait that gives up when PowerShell is blocked) fails", async () => {
    expect(failed(await verifyUpdateScriptPatch(bundle(PATCHED_INDEX.replace(UPDATE_SCRIPT_FALLBACK_LINE, ""))))).toEqual(["update script falls back when the check cannot run"]);
  });

  test("a bundle with the marker but also the stock wait line fails, and a missing bundle fails closed", async () => {
    expect(failed(await verifyUpdateScriptPatch(bundle(`${PATCHED_INDEX}\n${STOCK_INDEX}`)))).toEqual(["update script no longer waits for any bun.exe"]);
    expect(failed(await verifyUpdateScriptPatch(bundle(null)))).toEqual(["main bundle exists"]);
  });
});

describe("verifyUpdateAddress (P24)", () => {
  function versionJson(baseUrl: unknown, raw?: string): string {
    const root = mkdtempSync(join(tmpdir(), "agt-verify-url-"));
    roots.push(root);
    const file = join(root, "version.json");
    writeFileSync(file, raw ?? JSON.stringify({ version: "1", baseUrl }));
    return file;
  }

  test("a stable build must hold the GitHub release address and nothing else", async () => {
    expect(failed(await verifyUpdateAddress(versionJson(DEFAULT_UPDATE_BASE_URL), "stable"))).toEqual([]);
    expect(failed(await verifyUpdateAddress(versionJson("https://updates.example.com"), "stable"))).toEqual(["update address is the release address"]);
    expect(failed(await verifyUpdateAddress(versionJson(undefined), "stable"))).toEqual(["update address is the release address"]);
  });

  test("a canary build may hold another https (or localhost) address, but not a plain http or empty one", async () => {
    expect(failed(await verifyUpdateAddress(versionJson("https://updates.example.com/canary"), "canary"))).toEqual([]);
    expect(failed(await verifyUpdateAddress(versionJson("http://localhost:8080"), "canary"))).toEqual([]);
    expect(failed(await verifyUpdateAddress(versionJson("http://updates.example.com"), "canary"))).toEqual(["update address is usable"]);
    expect(failed(await verifyUpdateAddress(versionJson(""), "canary"))).toEqual(["update address is usable"]);
  });

  test("a missing or unreadable version.json fails closed", async () => {
    expect(failed(await verifyUpdateAddress(join(tmpdir(), "no-such-dir", "version.json"), "stable"))).toEqual(["version.json exists"]);
    expect(failed(await verifyUpdateAddress(versionJson(null, "{nope"), "stable"))).toEqual(["version.json parses"]);
  });
});

describe("verifyWindowsApp (P23, P24, T13)", () => {
  function winApp(over: { bunVersion?: string | null; bunExe?: boolean; index?: string; host?: boolean; keyHelper?: boolean; baseUrl?: string } = {}): string {
    const root = mkdtempSync(join(tmpdir(), "agt-verify-win-"));
    roots.push(root);
    const app = join(root, "Agetor");
    mkdirSync(join(app, "bin"), { recursive: true });
    mkdirSync(join(app, "Resources", "app", "bun"), { recursive: true });
    mkdirSync(join(app, "Resources", "app", "daemon"), { recursive: true });
    if (over.bunExe !== false) writeFileSync(join(app, "bin", "bun.exe"), "MZ");
    if (over.bunVersion !== null) writeFileSync(join(app, "Resources", "build.json"), JSON.stringify({ bunVersion: over.bunVersion ?? WINDOWS_BUN_VERSION }));
    writeFileSync(join(app, "Resources", "app", "bun", "index.js"), over.index ?? PATCHED_INDEX);
    if (over.host !== false) writeFileSync(join(app, "Resources", "app", "daemon", "agent-host.js"), "x");
    mkdirSync(join(app, "Resources", "app", "bin"));
    if (over.keyHelper !== false) writeFileSync(join(app, "Resources", "app", "bin", "agetor-keyhelper.exe"), "MZ");
    writeFileSync(join(app, "Resources", "version.json"), JSON.stringify({ baseUrl: over.baseUrl ?? DEFAULT_UPDATE_BASE_URL }));
    return app;
  }

  test("a correct Windows app passes every check", async () => {
    const checks = await verifyWindowsApp(winApp(), { channel: "stable" });
    expect(failed(checks)).toEqual([]);
    expect(checks.map((c) => c.name)).toEqual(expect.arrayContaining(["bundled Bun version", "update script is patched", "daemon agent-host.js", "update address is the release address"]));
  });

  test("the pinned version is 1.4.5", () => {
    expect(WINDOWS_BUN_VERSION).toBe("1.4.5");
  });

  test("an older or missing bundled Bun fails: the version, then the minimum", async () => {
    expect(failed(await verifyWindowsApp(winApp({ bunVersion: "1.3.13" })))).toEqual(["bundled Bun version", "bundled Bun is not older than the minimum"]);
    expect(failed(await verifyWindowsApp(winApp({ bunVersion: "1.3.14" })))).toEqual(["bundled Bun version"]); // new enough, but not the pin
    expect(failed(await verifyWindowsApp(winApp({ bunVersion: null })))).toEqual(["bundled Bun version", "bundled Bun is not older than the minimum"]);
    expect(failed(await verifyWindowsApp(winApp({ bunExe: false })))).toEqual(["bundled bun.exe exists"]);
  });

  test("a missing key helper fails: such an app could not pair a phone", async () => {
    expect(failed(await verifyWindowsApp(winApp({ keyHelper: false })))).toEqual(["key helper"]);
  });

  test("an unpatched update script, a missing agent host and a stable build with another update address each fail alone", async () => {
    expect(failed(await verifyWindowsApp(winApp({ index: STOCK_INDEX })))).toEqual(["update script is patched", "update script falls back when the check cannot run", "update script no longer waits for any bun.exe"]);
    expect(failed(await verifyWindowsApp(winApp({ host: false })))).toEqual(["daemon agent-host.js"]);
    expect(failed(await verifyWindowsApp(winApp({ baseUrl: "https://updates.example.com" }), { channel: "stable" }))).toEqual(["update address is the release address"]);
    expect(failed(await verifyWindowsApp(winApp({ baseUrl: "https://updates.example.com" }), { channel: "canary" }))).toEqual([]);
  });
});

describe("verifyNoMultiplexer: no tmux, psmux or terminfo in a bundle", () => {
  const NAME = "no tmux, psmux or terminfo in the app";
  /** A hand-assembled app folder holding the given relative files (a path ending in "/" is an empty directory). */
  function files(paths: string[]): string {
    const root = mkdtempSync(join(tmpdir(), "agt-verify-nomux-"));
    roots.push(root);
    for (const p of paths) {
      if (p.endsWith("/")) mkdirSync(join(root, p), { recursive: true });
      else {
        mkdirSync(join(root, p, ".."), { recursive: true });
        writeFileSync(join(root, p), "x");
      }
    }
    return root;
  }

  test("a bundle with the helpers and the daemon folder but no multiplexer passes", async () => {
    const root = files(["Contents/MacOS/launcher", "Contents/Resources/app/bin/disclaim", "Contents/Resources/app/daemon/agent-host.js", "Resources/app/bin/bun.exe"]);
    expect(await verifyNoMultiplexer(root)).toEqual([{ name: NAME, ok: true, detail: "none" }]);
  });

  test("a tmux or psmux binary anywhere in the tree fails, and names the path", async () => {
    for (const bad of ["Contents/Resources/app/bin/tmux", "Resources/app/bin/tmux.exe", "Resources/app/bin/psmux.exe", "Resources/app/bin/pmux.exe", "Contents/Resources/app/bin/TMUX"]) {
      const checks = await verifyNoMultiplexer(files(["Contents/MacOS/launcher", bad]));
      expect(failed(checks)).toEqual([NAME]);
      expect(checks[0]!.detail).toContain(bad);
    }
  });

  test("a terminfo directory (even an empty one), a .terminfo file or ncurses' licence fails", async () => {
    expect(failed(await verifyNoMultiplexer(files(["Contents/Resources/app/bin/terminfo/x/xterm-256color"])))).toEqual([NAME]);
    expect(failed(await verifyNoMultiplexer(files(["Contents/Resources/app/bin/terminfo/"])))).toEqual([NAME]);
    expect(failed(await verifyNoMultiplexer(files(["Contents/Resources/app/bin/xterm-256color.terminfo"])))).toEqual([NAME]);
    expect(failed(await verifyNoMultiplexer(files(["Contents/Resources/app/bin/LICENSE-ncurses.txt"])))).toEqual([NAME]);
  });

  test("a name that only contains the word (a bundle file, a longer name) is not a multiplexer", async () => {
    expect(failed(await verifyNoMultiplexer(files(["Contents/Resources/app/daemon/legacy-tmux.js", "Resources/app/bun/tmuxy.js", "Resources/app/bin/notmux"])))).toEqual([]);
  });

  test("a missing folder fails closed", async () => {
    expect(failed(await verifyNoMultiplexer(join(tmpdir(), "agt-no-such-app")))).toEqual([NAME]);
  });

  test("the Windows layout check carries it: a psmux.exe in the app fails verifyWindowsApp and nothing else", async () => {
    const root = mkdtempSync(join(tmpdir(), "agt-verify-win-nomux-"));
    roots.push(root);
    const app = join(root, "Agetor");
    mkdirSync(join(app, "bin"), { recursive: true });
    mkdirSync(join(app, "Resources", "app", "bun"), { recursive: true });
    mkdirSync(join(app, "Resources", "app", "daemon"), { recursive: true });
    writeFileSync(join(app, "bin", "bun.exe"), "MZ");
    writeFileSync(join(app, "bin", "psmux.exe"), "MZ");
    writeFileSync(join(app, "Resources", "build.json"), JSON.stringify({ bunVersion: WINDOWS_BUN_VERSION }));
    writeFileSync(join(app, "Resources", "app", "bun", "index.js"), PATCHED_INDEX);
    writeFileSync(join(app, "Resources", "app", "daemon", "agent-host.js"), "x");
    mkdirSync(join(app, "Resources", "app", "bin"));
    writeFileSync(join(app, "Resources", "app", "bin", "agetor-keyhelper.exe"), "MZ");
    writeFileSync(join(app, "Resources", "version.json"), JSON.stringify({ baseUrl: DEFAULT_UPDATE_BASE_URL }));
    expect(failed(await verifyWindowsApp(app, { channel: "stable" }))).toEqual([NAME]);
  });
});

describe("the agent host in the daemon folder (macOS layout check)", () => {
  test("verifyBackgroundLayout names agent-host.js, and reports it missing", async () => {
    const withHost = tree({ daemon: { "login-daemon.js": "x", "headless.js": "y", "agent-host.js": "z" } });
    const without = tree({ daemon: { "login-daemon.js": "x", "headless.js": "y" } });
    const named = (checks: Array<{ name: string; ok: boolean }>) => checks.filter((c) => c.name.startsWith("daemon "));
    expect(named(await verifyBackgroundLayout(withHost))).toEqual([
      { name: "daemon login-daemon.js", ok: true, detail: expect.any(String) },
      { name: "daemon headless.js", ok: true, detail: expect.any(String) },
      { name: "daemon agent-host.js", ok: true, detail: expect.any(String) },
    ]);
    expect(failed(named(await verifyBackgroundLayout(without)))).toEqual(["daemon agent-host.js"]);
  });
});

/** The update.bat text the installed (patched) Updater.ts would write for an app at `runningAppWin`. */
function renderUpdateScript(updaterSource: string, runningAppWin: string): string {
  const start = updaterSource.indexOf("const updateScript = `") + "const updateScript = ".length;
  const template = updaterSource.slice(start, updaterSource.indexOf("`;", start) + 1);
  return new Function("runningAppWin", "newAppWin", "extractionDirWin", "launcherPathWin", `return ${template};`)(runningAppWin, "N", "E", "L") as string;
}

describe("the patched update.bat (P24)", () => {
  const root = join(import.meta.dir, "..");
  const script = renderUpdateScript(readFileSync(join(root, "node_modules/electrobun/dist/api/bun/core/Updater.ts"), "utf8"), "C:\\Users\\x\\AppData\\Local\\Agetor\\app");
  const lines = script.split(/\r?\n/);
  const at = (needle: string) => lines.findIndex((l) => l.includes(needle));

  test("it waits only for programs under the app folder: the folder is handed to PowerShell, with its trailing backslash, and no tasklist line names bun.exe", () => {
    expect(script).toContain('set "agetorAppDir=C:\\Users\\x\\AppData\\Local\\Agetor\\app\\"');
    expect(script).toContain("$env:agetorAppDir");
    expect(script).not.toContain(STOCK_BUN_WAIT_LINE);
    expect(script).not.toContain('IMAGENAME eq bun Helper.exe');
  });

  test("only exit 3 waits; exit 0 ends the wait; any other exit code (PowerShell missing, blocked, refused) falls back to Electrobun's own wait for launcher.exe", () => {
    const ps = at("powershell ");
    const waits = at("if %errorlevel% EQU 3 goto waitsleep");
    const done = at(UPDATE_SCRIPT_FALLBACK_LINE);
    const fallback = at('tasklist /FI "IMAGENAME eq launcher.exe"');
    const giveUp = at(":waitdone");
    expect(ps).toBeGreaterThan(-1);
    expect([ps, waits, done, fallback, giveUp].every((n, i, a) => n > -1 && (i === 0 || n > a[i - 1]!))).toBe(true);
    expect(lines[fallback]).toContain("goto waitsleep");
    expect(lines[fallback + 1]).toBe("goto waitdone");
  });

  test("the folder match is a case-insensitive string comparison that needs no .NET enum, which PowerShell's constrained language mode refuses", () => {
    expect(script).toContain(".ToLower().StartsWith(");
    expect(script).not.toContain("StringComparison");
    expect(script).not.toContain("OrdinalIgnoreCase");
  });

  test("the wait is bounded, and its comment does not claim a number of minutes it does not keep", () => {
    expect(script).toContain("if %waitCount% GEQ 180 goto waitdone");
    expect(script).not.toContain("about 3 minutes");
  });
});

describe("the repository's pins (T13)", () => {
  const root = join(import.meta.dir, "..");
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
    overrides: Record<string, string>;
    patchedDependencies: Record<string, string>;
  };

  test("the Agent SDK is pinned to exactly 0.3.337, with no range", () => {
    expect(pkg.dependencies["@anthropic-ai/claude-agent-sdk"]).toBe("0.3.337");
  });

  test("every platform package of the installed SDK is overridden to the empty stub, which is a real package", () => {
    const sdk = JSON.parse(readFileSync(join(root, "node_modules/@anthropic-ai/claude-agent-sdk/package.json"), "utf8")) as { optionalDependencies: Record<string, string> };
    const platformPackages = Object.keys(sdk.optionalDependencies);
    expect(platformPackages.length).toBeGreaterThanOrEqual(8);
    for (const name of platformPackages) expect(pkg.overrides[name], name).toBe("file:./patches/stubs/empty-package");
    expect(JSON.parse(readFileSync(join(root, "patches/stubs/empty-package/package.json"), "utf8")).name).toBeTruthy();
    // and the install holds none of the binaries
    for (const name of platformPackages) expect(existsSync(join(root, "node_modules", name, "claude")), `${name} has a claude binary`).toBe(false);
  });

  test("Electrobun's update script is patched: package.json names the patch, the patch carries the marker, and the installed copy has it", () => {
    const patchFile = pkg.patchedDependencies["electrobun@1.18.1"];
    expect(patchFile).toBe("patches/electrobun@1.18.1.patch");
    expect(readFileSync(join(root, patchFile!), "utf8")).toContain(UPDATE_SCRIPT_MARKER);
    const updater = readFileSync(join(root, "node_modules/electrobun/dist/api/bun/core/Updater.ts"), "utf8");
    expect(updater).toContain(UPDATE_SCRIPT_MARKER);
    expect(updater).not.toContain(STOCK_BUN_WAIT_LINE);
  });
});

// =====================================================================================================================
// The dictation helper's release checks (docs/plans/agetor-whisper.md T2 / TT6). Each check is shown to PASS on a good fixture and
// to FAIL, alone, on a copy broken in exactly that one way: the fixtures are built here, the signing tools are scripted.
// =====================================================================================================================

describe("the dictation test seams are forbidden in every shipped JavaScript file", () => {
  const SEAMS = ["AGETOR_DICTATION_BIN", "AGETOR_DICTATION_MODEL_BASE"] as const;

  test("both seam names are on the forbidden list (a rename of either would otherwise ship it)", () => {
    for (const seam of SEAMS) expect(RELEASE_FORBIDDEN_STRINGS).toContain(seam);
  });

  test("each one in the main bundle, a daemon bundle or the CLI fails, names the file and the seam, and leaves every other check green", async () => {
    for (const seam of SEAMS) {
      const inMain = await verifyReleaseBundles(tree({ main: `const bin = process.env.${seam};` }));
      expect(failed(inMain)).toEqual(["no test seam in Contents/Resources/app/bun/index.js"]);
      expect(inMain.find((c) => !c.ok)?.detail).toContain(seam);

      const inDaemon = await verifyReleaseBundles(tree({ daemon: { "headless.js": "ok", "login-daemon.js": `x ${seam} y` } }));
      expect(failed(inDaemon)).toEqual(["no test seam in Contents/Resources/app/daemon/login-daemon.js"]);
      expect(inDaemon.find((c) => !c.ok)?.detail).toContain(seam);

      const inCli = await verifyReleaseBundles(tree({ cli: `#!/bin/sh\n# ${seam}` }));
      expect(failed(inCli)).toEqual(["no test seam in Contents/Resources/app/bin/agetor"]);
    }
  });

  test("a clean bundle that merely mentions dictation passes (the check is the seam NAMES, not the feature)", async () => {
    const main = "const helper = 'agetor-dictation'; const base = DICTATION_MODEL_BASE; fetch(base); // AGETOR_DICTATION is not a seam";
    expect(failed(await verifyReleaseBundles(tree({ main })))).toEqual([]);
  });

  test("both seams at once are both named in the one failed check", async () => {
    const checks = await verifyReleaseBundles(tree({ main: `${SEAMS[0]} ${SEAMS[1]}` }));
    const bad = checks.filter((c) => !c.ok);
    expect(bad).toHaveLength(1);
    expect(bad[0]!.detail).toContain(SEAMS[0]);
    expect(bad[0]!.detail).toContain(SEAMS[1]);
  });
});

describe("dictation: the pure rules", () => {
  test("entitlementIsBooleanTrue accepts only <true/> after the key, and in either spelling", () => {
    const key = DICTATION_ENTITLEMENT;
    expect(key).toBe("com.apple.security.device.audio-input");
    expect(entitlementIsBooleanTrue(`<dict><key>${key}</key><true/></dict>`, key)).toBe(true);
    expect(entitlementIsBooleanTrue(`<dict><key>${key}</key>\n\t<true />\n</dict>`, key)).toBe(true);
    // broken copies
    expect(entitlementIsBooleanTrue(`<dict><key>${key}</key><string>true</string></dict>`, key)).toBe(false); // a string is signed as a string
    expect(entitlementIsBooleanTrue(`<dict><key>${key}</key><false/></dict>`, key)).toBe(false);
    expect(entitlementIsBooleanTrue(`<dict><key>${key}</key><integer>1</integer></dict>`, key)).toBe(false);
    expect(entitlementIsBooleanTrue("<dict></dict>", key)).toBe(false);
    expect(entitlementIsBooleanTrue(`<dict><key>com.apple.security.cs.allow-jit</key><true/></dict>`, key)).toBe(false); // another key's true
    expect(entitlementIsBooleanTrue(`<dict><key>${key}x</key><true/></dict>`, key)).toBe(false);
    expect(entitlementIsBooleanTrue(`<dict><key>${key}</key><false/><key>other</key><true/></dict>`, key)).toBe(false);
    expect(entitlementIsBooleanTrue("", key)).toBe(false);
  });

  test("parseMinOs reads LC_BUILD_VERSION minos, the older LC_VERSION_MIN_MACOSX version, or nothing", () => {
    expect(parseMinOs("Load command 9\n      cmd LC_BUILD_VERSION\n  cmdsize 32\n platform 1\n    minos 14.0\n      sdk 15.2")).toBe("14.0");
    expect(parseMinOs("      cmd LC_BUILD_VERSION\n platform 1\n    minos 11.3.1\n")).toBe("11.3.1");
    expect(parseMinOs("      cmd LC_VERSION_MIN_MACOSX\n  cmdsize 16\n  version 10.15\n      sdk 11.0")).toBe("10.15");
    expect(parseMinOs("no load commands here")).toBeNull();
    expect(parseMinOs("")).toBeNull();
  });

  test("minOsAtMost compares dotted versions part by part, and an absent or odd version is a no", () => {
    expect(DICTATION_HELPER_MAX_MIN_OS).toBe(DICTATION_MIN_OS);
    for (const ok of ["14.0", "14", "13.3.1", "11.0", "10.15"]) expect(minOsAtMost(ok, "14.0")).toBe(true);
    for (const bad of ["14.0.1", "14.1", "15.0", "26.0", null, "", "abc", "14.x", "14..0"]) expect(minOsAtMost(bad, "14.0")).toBe(false);
    expect(minOsAtMost("14.0", "garbage")).toBe(false);
  });

  test("findBuildPaths finds each build-machine prefix", () => {
    expect(BUILD_PATH_MARKERS).toEqual(["/Users/", "/private/"]);
    expect(findBuildPaths("clean strings /usr/lib/libSystem.B.dylib")).toEqual([]);
    const home = ["", "Users", ""].join("/"); // built from parts so this file holds no machine path itself
    expect(findBuildPaths(`a ${home}dev/x b`)).toEqual(["/Users/"]);
    expect(findBuildPaths(`a /private/var/y b ${home}dev/x`)).toEqual(["/Users/", "/private/"]);
  });

  test("checkDictationPlist: our text and 14.0, nothing else (an Electrobun generic text, a missing key, a different OS each fail one check)", () => {
    const good: PlistValues = { usageText: DICTATION_USAGE_TEXT, minOS: DICTATION_MIN_OS };
    expect(checkDictationPlist("inner", good).every((c) => c.ok)).toBe(true);
    expect(checkDictationPlist("inner", good).map((c) => c.name)).toEqual(["inner microphone usage text", "inner minimum macOS version"]);
    expect(failed(checkDictationPlist("x", { ...good, usageText: "This app requires access for audio input" }))).toEqual(["x microphone usage text"]);
    expect(failed(checkDictationPlist("x", { ...good, usageText: `${DICTATION_USAGE_TEXT} ` }))).toEqual(["x microphone usage text"]); // exact
    expect(failed(checkDictationPlist("x", { ...good, usageText: null }))).toEqual(["x microphone usage text"]);
    expect(failed(checkDictationPlist("x", { ...good, minOS: null }))).toEqual(["x minimum macOS version"]);
    expect(failed(checkDictationPlist("x", { ...good, minOS: "13.0" }))).toEqual(["x minimum macOS version"]); // the app needs exactly what the helper needs
    expect(failed(checkDictationPlist("x", { usageText: null, minOS: null }))).toEqual(["x microphone usage text", "x minimum macOS version"]);
  });

  test("checkDictationEntitlement: unreadable entitlements fail closed", () => {
    expect(checkDictationEntitlement("app", `<dict><key>${DICTATION_ENTITLEMENT}</key><true/></dict>`)).toMatchObject({ name: "app microphone entitlement", ok: true });
    const unreadable = checkDictationEntitlement("app", null);
    expect(unreadable.ok).toBe(false);
    expect(unreadable.detail).toContain("unreadable");
    expect(checkDictationEntitlement("wrapper", "<dict/>")).toMatchObject({ name: "wrapper microphone entitlement", ok: false });
  });
});

// --- fixtures for verifyDictationLayout / verifyDictationWrapper ---------------------------------------------------------

const REPO_ROOT = join(import.meta.dir, "..");
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
/** The real pinned Silero model, when this checkout has built it (vendor/ and the whisper.cpp cache are gitignored). A hash cannot be forged. */
const REAL_VAD: string | null =
  [join(REPO_ROOT, "vendor/dictation/silero-vad.bin"), join(REPO_ROOT, ".cache/dictation-build/whisper.cpp/models/for-tests-silero-v6.2.0-ggml.bin")].find(
    (p) => existsSync(p) && sha256(readFileSync(p)) === DICTATION_VAD_SHA256,
  ) ?? null;
if (REAL_VAD === null) console.warn("SKIPPED LOUDLY (TT6): the pinned Silero VAD file is not in this checkout (run `bun run vendor:dictation`), so the 'a good bundle passes every dictation check' test did not run; every other dictation check ran against a stand-in VAD file.");
const VAD_CHECK = "dictation VAD model SHA-256";
/** Failed check names, leaving out the VAD hash when only a stand-in file could be used (that check has its own tests below). */
const failedBesidesVad = (checks: Array<{ name: string; ok: boolean }>) => failed(checks).filter((n) => n !== VAD_CHECK);

interface DictTree {
  /** The helper's bytes; null leaves it out. */
  helper?: string | null;
  vad?: "real" | "stand-in" | "missing";
  licences?: "ok" | "empty" | "missing";
  loginItem?: boolean;
}
/** A hand-assembled inner .app with the dictation files where electrobun.config.ts's `copy` puts them. */
function dictTree(opts: DictTree = {}): string {
  const root = mkdtempSync(join(tmpdir(), "agt-verify-dictation-"));
  roots.push(root);
  const app = join(root, "Agetor.app");
  const bin = join(app, "Contents/Resources/app/bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
  if (opts.helper !== null) writeFileSync(join(bin, "agetor-dictation"), Buffer.from(opts.helper ?? "Ïúíþ arm64 helper with only system strings", "latin1"));
  const vad = opts.vad ?? (REAL_VAD ? "real" : "stand-in");
  if (vad === "real" && REAL_VAD) writeFileSync(join(bin, "silero-vad.bin"), readFileSync(REAL_VAD));
  else if (vad !== "missing") writeFileSync(join(bin, "silero-vad.bin"), "not the pinned speech model");
  if (opts.licences !== "missing") writeFileSync(join(bin, "LICENSES.txt"), opts.licences === "empty" ? "" : "whisper.cpp: MIT\nSilero VAD: MIT\n");
  if (opts.loginItem !== false) writeFileSync(join(app, "Contents/MacOS/agetor-login-item"), "login item");
  return app;
}

const GOOD_ENTITLEMENTS = `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/><key>${DICTATION_ENTITLEMENT}</key><true/></dict></plist>`;
const GOOD_OTOOL = "Load command 8\n      cmd LC_SEGMENT_64\nLoad command 9\n      cmd LC_BUILD_VERSION\n  cmdsize 32\n platform 1\n    minos 14.0\n      sdk 15.2\n   ntools 1";

interface DictRun {
  verifyOk?: boolean;
  /** `codesign -dvv` fails: the helper is not signed at all. */
  unsigned?: boolean;
  authority?: string;
  flags?: string;
  timestamp?: boolean;
  team?: string;
  archs?: string;
  lipoFails?: boolean;
  otool?: string;
  otoolFails?: boolean;
  /** The entitlements `codesign -d --entitlements :-` prints for a target path; null means codesign fails; undefined the good ones. */
  entitlements?: (target: string) => string | null | undefined;
}
/** A scripted `run`: the codesign, lipo and otool answers a correct release helper would give, with one thing changed per test. */
function dictRunner(over: DictRun = {}) {
  const team = over.team ?? TEAM;
  return async (cmd: string[]): Promise<{ code: number; out: string }> => {
    const target = cmd[cmd.length - 1]!;
    if (cmd[0] === "codesign" && cmd.includes("--verify")) return over.verifyOk === false ? { code: 1, out: `${target}: a sealed resource is missing or invalid` } : { code: 0, out: "valid on disk" };
    if (cmd[0] === "codesign" && cmd.includes("-dvv")) {
      if (over.unsigned) return { code: 1, out: `${target}: code object is not signed at all` };
      const lines = [`Executable=${target}`, `CodeDirectory v=20500 size=1000 flags=${over.flags ?? "0x10000(runtime)"} hashes=10+2 location=embedded`, `Authority=${over.authority ?? `Developer ID Application: Someone (${team})`}`, "Authority=Developer ID Certification Authority", "Authority=Apple Root CA"];
      if (over.timestamp !== false) lines.push("Timestamp=Dec 7, 2026 at 12:00:00");
      lines.push(`TeamIdentifier=${team}`);
      return { code: 0, out: lines.join("\n") };
    }
    if (cmd[0] === "codesign" && cmd.includes("--entitlements")) {
      const e = over.entitlements ? over.entitlements(target) : undefined;
      return e === null ? { code: 1, out: "not signed" } : { code: 0, out: e ?? GOOD_ENTITLEMENTS };
    }
    if (cmd[0] === "lipo") return over.lipoFails ? { code: 1, out: "can't open file" } : { code: 0, out: over.archs ?? "arm64\n" };
    if (cmd[0] === "otool") return over.otoolFails ? { code: 1, out: "not a Mach-O" } : { code: 0, out: over.otool ?? GOOD_OTOOL };
    return { code: 127, out: "unexpected command" };
  };
}
const GOOD_PLIST: PlistValues = { usageText: DICTATION_USAGE_TEXT, minOS: DICTATION_MIN_OS };
const plistOf = (v: PlistValues | Error) => (): PlistValues => {
  if (v instanceof Error) throw v;
  return v;
};
const inner = (app: string, run: ReturnType<typeof dictRunner>, plist: PlistValues | Error = GOOD_PLIST) => verifyDictationLayout(app, { run, readPlist: plistOf(plist) });
const entitlementsWithout = (replacement: string) => (target: string) => (target.endsWith("agetor-login-item") ? undefined : replacement);

describe("verifyDictationLayout: a good bundle passes, and each check fails alone on a broken copy", () => {
  (REAL_VAD ? test : test.skip)("a correct inner bundle passes every dictation check", async () => {
    const checks = await inner(dictTree(), dictRunner());
    expect(failed(checks)).toEqual([]);
    expect(checks.map((c) => c.name)).toEqual([
      "dictation helper exists",
      "dictation helper signature valid",
      "dictation helper Developer ID",
      "dictation helper hardened runtime",
      "dictation helper timestamp",
      "dictation helper team",
      "dictation helper architecture",
      "dictation helper minimum macOS",
      "dictation helper holds no build path",
      "dictation helper holds no test seam",
      "dictation VAD model SHA-256",
      "dictation licences",
      "app microphone entitlement",
      "login-item microphone entitlement",
      "inner microphone usage text",
      "inner minimum macOS version",
    ]);
  });

  test("with a stand-in VAD file, the VAD hash is the one and only failed check on an otherwise good bundle", async () => {
    expect(failed(await inner(dictTree({ vad: "stand-in" }), dictRunner()))).toEqual([VAD_CHECK]);
  });

  test("the helper missing fails `exists` and skips the checks that need the file", async () => {
    const checks = await inner(dictTree({ helper: null }), dictRunner());
    expect(failedBesidesVad(checks)).toEqual(["dictation helper exists"]);
    expect(checks.filter((c) => c.name.startsWith("dictation helper")).map((c) => c.name)).toEqual(["dictation helper exists"]);
  });

  test("a signature that no longer verifies fails `signature valid` (and only that)", async () => {
    expect(failedBesidesVad(await inner(dictTree(), dictRunner({ verifyOk: false })))).toEqual(["dictation helper signature valid"]);
  });

  test("an unsigned helper fails `signed`, and its Developer ID, runtime, timestamp and team are not guessed at", async () => {
    const checks = await inner(dictTree(), dictRunner({ unsigned: true }));
    expect(failedBesidesVad(checks)).toEqual(["dictation helper signed"]);
    expect(checks.map((c) => c.name)).not.toContain("dictation helper Developer ID");
  });

  test("a helper signed by anything but a Developer ID Application identity (ad hoc, a development certificate) fails", async () => {
    expect(failedBesidesVad(await inner(dictTree(), dictRunner({ authority: "Apple Development: Someone (ABCDE12345)" })))).toEqual(["dictation helper Developer ID"]);
    expect(failedBesidesVad(await inner(dictTree(), dictRunner({ authority: "(none)" })))).toEqual(["dictation helper Developer ID"]);
  });

  test("a helper without the hardened runtime fails (notarization refuses it)", async () => {
    expect(failedBesidesVad(await inner(dictTree(), dictRunner({ flags: "0x2(adhoc)" })))).toEqual(["dictation helper hardened runtime"]);
    expect(failedBesidesVad(await inner(dictTree(), dictRunner({ flags: "0x0(none)" })))).toEqual(["dictation helper hardened runtime"]);
    expect(failedBesidesVad(await inner(dictTree(), dictRunner({ flags: "0x10002(adhoc,runtime)" })))).toEqual([]); // runtime among the flags counts
  });

  test("a helper without a secure timestamp fails", async () => {
    expect(failedBesidesVad(await inner(dictTree(), dictRunner({ timestamp: false })))).toEqual(["dictation helper timestamp"]);
  });

  test("a helper signed by another team fails `team`", async () => {
    const checks = await inner(dictTree(), dictRunner({ team: "AAAAAAAAAA" }));
    expect(failedBesidesVad(checks)).toEqual(["dictation helper team"]);
    expect(checks.find((c) => c.name === "dictation helper team")?.detail).toContain("AAAAAAAAAA");
  });

  test("a helper that is not exactly arm64 (x86_64, universal, or unreadable) fails", async () => {
    expect(failedBesidesVad(await inner(dictTree(), dictRunner({ archs: "x86_64\n" })))).toEqual(["dictation helper architecture"]);
    expect(failedBesidesVad(await inner(dictTree(), dictRunner({ archs: "x86_64 arm64\n" })))).toEqual(["dictation helper architecture"]);
    expect(failedBesidesVad(await inner(dictTree(), dictRunner({ lipoFails: true })))).toEqual(["dictation helper architecture"]);
  });

  test("a helper built for a newer macOS than the app's 14.0, or with no readable minimum, fails; older passes", async () => {
    const minos = (v: string) => `      cmd LC_BUILD_VERSION\n  cmdsize 32\n platform 1\n    minos ${v}\n      sdk 15.2`;
    expect(failedBesidesVad(await inner(dictTree(), dictRunner({ otool: minos("15.0") })))).toEqual(["dictation helper minimum macOS"]);
    expect(failedBesidesVad(await inner(dictTree(), dictRunner({ otool: minos("26.0") })))).toEqual(["dictation helper minimum macOS"]);
    expect(failedBesidesVad(await inner(dictTree(), dictRunner({ otool: "no build version at all" })))).toEqual(["dictation helper minimum macOS"]);
    expect(failedBesidesVad(await inner(dictTree(), dictRunner({ otoolFails: true })))).toEqual(["dictation helper minimum macOS"]);
    expect(failedBesidesVad(await inner(dictTree(), dictRunner({ otool: minos("13.0") })))).toEqual([]);
  });

  test("a helper that still holds its inference-failure test seam fails (R-M4 seam guard)", async () => {
    const checks = await inner(dictTree({ helper: "Ïúíþ code AGETOR_DICTATION_FAIL_INFERENCE code" }), dictRunner());
    expect(failedBesidesVad(checks)).toEqual(["dictation helper holds no test seam"]);
  });

  test("a build-machine path inside the helper fails and names it", async () => {
    for (const marker of BUILD_PATH_MARKERS) {
      const checks = await inner(dictTree({ helper: `Ïúíþ code ${marker}builder/whisper.cpp/ggml.c code` }), dictRunner());
      expect(failedBesidesVad(checks)).toEqual(["dictation helper holds no build path"]);
      expect(checks.find((c) => !c.ok && c.name.includes("build path"))?.detail).toContain(marker);
    }
  });

  test("the speech model: missing fails, any other bytes fail on the hash, and the detail shows the expected hash", async () => {
    expect(failed(await inner(dictTree({ vad: "missing" }), dictRunner()))).toEqual(["dictation VAD model"]);
    const wrong = await inner(dictTree({ vad: "stand-in" }), dictRunner());
    expect(failed(wrong)).toEqual([VAD_CHECK]);
    expect(wrong.find((c) => c.name === VAD_CHECK)?.detail).toContain(DICTATION_VAD_SHA256);
    expect(DICTATION_VAD_SHA256).toMatch(/^[0-9a-f]{64}$/);
  });

  test("the licences: missing and empty both fail (the credits ship with the binary)", async () => {
    expect(failedBesidesVad(await inner(dictTree({ licences: "missing" }), dictRunner()))).toEqual(["dictation licences"]);
    expect(failedBesidesVad(await inner(dictTree({ licences: "empty" }), dictRunner()))).toEqual(["dictation licences"]);
  });

  test("the app's microphone entitlement must be the boolean true: a string, false, absent, or unreadable fails", async () => {
    const withKey = (v: string) => `<dict><key>${DICTATION_ENTITLEMENT}</key>${v}</dict>`;
    for (const broken of [withKey("<string>true</string>"), withKey("<false/>"), "<dict><key>com.apple.security.cs.allow-jit</key><true/></dict>", ""]) {
      expect(failedBesidesVad(await inner(dictTree(), dictRunner({ entitlements: entitlementsWithout(broken) })))).toEqual(["app microphone entitlement"]);
    }
    expect(failedBesidesVad(await inner(dictTree(), dictRunner({ entitlements: entitlementsWithout(null as unknown as string) })))).toEqual(["app microphone entitlement"]);
  });

  test("the login-item helper needs the entitlement too (every Mach-O in Contents/MacOS inherits the app's), or its absence fails", async () => {
    const onlyLoginItemBroken = (target: string) => (target.endsWith("agetor-login-item") ? "<dict><key>com.apple.security.cs.allow-jit</key><true/></dict>" : undefined);
    expect(failedBesidesVad(await inner(dictTree(), dictRunner({ entitlements: onlyLoginItemBroken })))).toEqual(["login-item microphone entitlement"]);
    const asString = (target: string) => (target.endsWith("agetor-login-item") ? `<dict><key>${DICTATION_ENTITLEMENT}</key><string>true</string></dict>` : undefined);
    expect(failedBesidesVad(await inner(dictTree(), dictRunner({ entitlements: asString })))).toEqual(["login-item microphone entitlement"]);
    const missing = await inner(dictTree({ loginItem: false }), dictRunner());
    expect(failedBesidesVad(missing)).toEqual(["login-item microphone entitlement"]);
    expect(missing.find((c) => c.name === "login-item microphone entitlement")?.detail).toContain("missing");
  });

  test("the inner Info.plist: our permission text, 14.0, and a plist that must exist", async () => {
    expect(failedBesidesVad(await inner(dictTree(), dictRunner(), { ...GOOD_PLIST, usageText: "This app requires access for audio input" }))).toEqual(["inner microphone usage text"]);
    expect(failedBesidesVad(await inner(dictTree(), dictRunner(), { ...GOOD_PLIST, minOS: null }))).toEqual(["inner minimum macOS version"]);
    expect(failedBesidesVad(await inner(dictTree(), dictRunner(), { ...GOOD_PLIST, minOS: "12.0" }))).toEqual(["inner minimum macOS version"]);
    const unreadable = await inner(dictTree(), dictRunner(), new Error("Info.plist not found: /x/Contents/Info.plist"));
    expect(failedBesidesVad(unreadable)).toEqual(["inner Info.plist"]);
    expect(unreadable.find((c) => c.name === "inner Info.plist")?.detail).toContain("not found");
  });

  test("several broken things at once are each reported (nothing hides behind the first failure)", async () => {
    const checks = await inner(dictTree({ licences: "missing", vad: "missing" }), dictRunner({ archs: "x86_64", timestamp: false }), { usageText: null, minOS: null });
    expect(failed(checks)).toEqual([
      "dictation helper timestamp",
      "dictation helper architecture",
      "dictation VAD model",
      "dictation licences",
      "inner microphone usage text",
      "inner minimum macOS version",
    ]);
  });
});

describe("verifyDictationWrapper: the wrapper .app's own entitlements and Info.plist", () => {
  const wrapperDir = () => {
    const root = mkdtempSync(join(tmpdir(), "agt-verify-wrapper-"));
    roots.push(root);
    mkdirSync(join(root, "Agetor.app/Contents"), { recursive: true });
    return join(root, "Agetor.app");
  };
  const wrap = (run: ReturnType<typeof dictRunner>, plist: PlistValues | Error = GOOD_PLIST) => verifyDictationWrapper(wrapperDir(), { run, readPlist: plistOf(plist) });

  test("a good wrapper passes its three checks", async () => {
    const checks = await wrap(dictRunner());
    expect(failed(checks)).toEqual([]);
    expect(checks.map((c) => c.name)).toEqual(["wrapper microphone entitlement", "wrapper microphone usage text", "wrapper minimum macOS version"]);
  });

  test("the wrapper's entitlement must be the boolean true (a string, or none, or unreadable fails)", async () => {
    for (const broken of [`<dict><key>${DICTATION_ENTITLEMENT}</key><string>true</string></dict>`, "<dict></dict>"]) {
      expect(failed(await wrap(dictRunner({ entitlements: () => broken })))).toEqual(["wrapper microphone entitlement"]);
    }
    expect(failed(await wrap(dictRunner({ entitlements: () => null })))).toEqual(["wrapper microphone entitlement"]);
  });

  test("the wrapper's own Info.plist: Electrobun writes it before any hook, so a missed postWrap shows up here", async () => {
    expect(failed(await wrap(dictRunner(), { usageText: "This app requires access for audio input", minOS: null }))).toEqual(["wrapper microphone usage text", "wrapper minimum macOS version"]);
    expect(failed(await wrap(dictRunner(), new Error("not a valid plist")))).toEqual(["wrapper Info.plist"]);
  });
});

describe("verifyDictationWrapper on a real Info.plist: the patch script and the release check agree", () => {
  const mac = process.platform === "darwin" && Bun.which("plutil") !== null ? test : test.skip;
  const generic = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n  <key>CFBundleName</key>\n  <string>Agetor</string>\n  <key>NSMicrophoneUsageDescription</key>\n  <string>This app requires access for audio input</string>\n</dict>\n</plist>\n`;

  mac("an Electrobun-written plist fails both plist checks; the same plist after patch-dictation-plist passes both", async () => {
    const root = mkdtempSync(join(tmpdir(), "agt-verify-realplist-"));
    roots.push(root);
    const app = join(root, "Agetor.app");
    mkdirSync(join(app, "Contents"), { recursive: true });
    const plist = join(app, "Contents/Info.plist");
    writeFileSync(plist, generic);
    const run = dictRunner();
    expect(failed(await verifyDictationWrapper(app, { run }))).toEqual(["wrapper microphone usage text", "wrapper minimum macOS version"]);
    patchInfoPlist(plist);
    expect(failed(await verifyDictationWrapper(app, { run }))).toEqual([]);
  });

  mac("a bundle with no Info.plist fails `Info.plist` instead of passing quietly", async () => {
    const root = mkdtempSync(join(tmpdir(), "agt-verify-noplist-"));
    roots.push(root);
    const app = join(root, "Agetor.app");
    mkdirSync(join(app, "Contents"), { recursive: true });
    expect(failed(await verifyDictationWrapper(app, { run: dictRunner() }))).toEqual(["wrapper Info.plist"]);
  });
});

describe("verifyLinuxApp (docs/architecture/linux.md)", () => {
  const KEY_HELPER = "Resources/app/bin/agetor-keyhelper";
  function linuxApp(over: { drop?: string[]; index?: string; baseUrl?: string; extra?: string } = {}): string {
    const root = mkdtempSync(join(tmpdir(), "agt-verify-linux-"));
    roots.push(root);
    const app = join(root, "Agetor");
    const files: Record<string, string> = {
      "bin/launcher": "ELF",
      "bin/bun": "ELF",
      "bin/libNativeWrapper.so": "ELF",
      "Resources/app/bun/index.js": over.index ?? PATCHED_INDEX,
      "Resources/app/bun/core-worker.js": "x",
      "Resources/app/daemon/agent-host.js": "x",
      "Resources/app/daemon/headless.js": "x",
      "Resources/app/daemon/login-daemon.js": "x",
      "Resources/app/daemon/core-worker.js": "x",
      "Resources/app/views/mainview/index.html": "<html></html>",
      [KEY_HELPER]: "ELF",
      "Resources/version.json": JSON.stringify({ baseUrl: over.baseUrl ?? DEFAULT_UPDATE_BASE_URL }),
    };
    if (over.extra) files[over.extra] = "x";
    for (const [rel, body] of Object.entries(files)) {
      if (over.drop?.includes(rel)) continue;
      mkdirSync(join(app, rel, ".."), { recursive: true });
      writeFileSync(join(app, rel), body, { mode: rel === KEY_HELPER ? 0o755 : 0o644 });
    }
    return app;
  }

  test("a correct Linux app passes every check", async () => {
    expect(failed(await verifyLinuxApp(linuxApp(), { channel: "stable" }))).toEqual([]);
  });

  test("a missing launcher, native wrapper or agent host fails by name", async () => {
    expect(failed(await verifyLinuxApp(linuxApp({ drop: ["bin/launcher", "bin/libNativeWrapper.so", "Resources/app/daemon/agent-host.js"] })))).toEqual([
      "app bin/launcher",
      "app bin/libNativeWrapper.so",
      "Resources/app/daemon/agent-host.js",
    ]);
  });

  test("a key helper that is missing or can't be started fails: such an app could not pair a phone", async () => {
    expect(failed(await verifyLinuxApp(linuxApp({ drop: [KEY_HELPER] })))).toEqual(["key helper"]);
    const app = linuxApp();
    chmodSync(join(app, KEY_HELPER), 0o644);
    expect(failed(await verifyLinuxApp(app))).toEqual(["key helper"]);
  });

  test("a stable build with a canary update address fails", async () => {
    expect(failed(await verifyLinuxApp(linuxApp({ baseUrl: "https://example.test/updates" }), { channel: "stable" }))).toEqual([
      "update address is the release address",
    ]);
  });

  test("a tmux binary anywhere in the app fails", async () => {
    expect(failed(await verifyLinuxApp(linuxApp({ extra: "bin/tmux" })))).toEqual(["no tmux, psmux or terminfo in the app"]);
  });
});
