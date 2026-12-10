import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_UPDATE_BASE_URL, STOCK_BUN_WAIT_LINE, UPDATE_SCRIPT_FALLBACK_LINE, UPDATE_SCRIPT_MARKER, WINDOWS_BUN_VERSION } from "./build-channel.ts";
import {
  COMPANION_MARKER,
  RELEASE_FORBIDDEN_STRINGS,
  profileTeamId,
  verifyBackgroundLayout,
  verifyKeyHelperLayout,
  verifyReleaseBundles,
  verifyNoMultiplexer,
  verifyUpdateAddress,
  verifyUpdateScriptPatch,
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

const PROFILE_PLIST = (team: string) => `<plist><dict><key>TeamIdentifier</key>\n<array>\n<string>${team}</string>\n</array></dict></plist>`;

/** A scripted `run`: codesign and security answers a correct build would give. */
function runner(over: { verifyOk?: boolean; sigTeam?: string; profileTeam?: string; entitlements?: string; profileUnreadable?: boolean } = {}) {
  const sigTeam = over.sigTeam ?? TEAM;
  return async (cmd: string[]): Promise<{ code: number; out: string }> => {
    if (cmd[0] === "codesign" && cmd.includes("--verify")) return over.verifyOk === false ? { code: 1, out: "invalid signature" } : { code: 0, out: "valid on disk" };
    if (cmd[0] === "codesign" && cmd.includes("-dvv")) return { code: 0, out: `Authority=Developer ID Application: Someone (${sigTeam})\nTeamIdentifier=${sigTeam}\nflags=0x10000(runtime)` };
    if (cmd[0] === "codesign" && cmd.includes("--entitlements")) return { code: 0, out: over.entitlements ?? `<dict><key>keychain-access-groups</key><array><string>${sigTeam}.dev.agetor.mac.keyhelper</string></array></dict>` };
    if (cmd[0] === "security") return over.profileUnreadable ? { code: 1, out: "no" } : { code: 0, out: PROFILE_PLIST(over.profileTeam ?? sigTeam) };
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
  function winApp(over: { bunVersion?: string | null; bunExe?: boolean; index?: string; host?: boolean; baseUrl?: string } = {}): string {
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
