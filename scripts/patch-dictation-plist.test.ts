// TT6 (docs/plans/agetor-whisper.md section 5, T2): every rule of scripts/patch-dictation-plist.ts, with fixture plists built in a temp
// dir, plus the entitlement and hook wiring in electrobun.config.ts that the script's header depends on. The script drives `plutil`, so
// the plist tests run on macOS only and say so out loud elsewhere. The matching release checks are in verify-release.test.ts.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DICTATION_MIN_OS,
  DICTATION_USAGE_TEXT,
  MIN_OS_KEY,
  USAGE_KEY,
  patchInfoPlist,
  readPlistValues,
  resolveTargetPlist,
  runPatch,
} from "./patch-dictation-plist.ts";

const REPO = path.resolve(import.meta.dir, "..");
const SCRIPT = path.join(REPO, "scripts", "patch-dictation-plist.ts");
const onMac = process.platform === "darwin" && Bun.which("plutil") !== null;
if (!onMac) console.warn("SKIPPED LOUDLY (TT6): no plutil on this machine, so the Info.plist patching tests did not run.");
const mac = onMac ? test : test.skip;

/** The generic text Electrobun's generateUsageDescriptions writes for a `true` audio-input entitlement. */
const ELECTROBUN_GENERIC_TEXT = "This app requires access for audio input";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
function tempRoot(): string {
  const r = mkdtempSync(path.join(tmpdir(), "agt-patch-plist-"));
  roots.push(r);
  return r;
}

const plistXml = (entries: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${entries}
</dict>
</plist>
`;
/** What Electrobun writes: a name and version, and the generic microphone text, with no minimum OS. */
const electrobunPlist = (usage: string | null = ELECTROBUN_GENERIC_TEXT) =>
  plistXml(`  <key>CFBundleName</key>\n  <string>Agetor</string>\n  <key>CFBundleVersion</key>\n  <string>1.2.4</string>\n${usage === null ? "" : `  <key>${USAGE_KEY}</key>\n  <string>${usage}</string>\n`}  <key>NSCameraUsageDescription</key>\n  <string>untouched camera text</string>`);

function writePlist(contents: string, name = "Info.plist"): string {
  const file = path.join(tempRoot(), name);
  writeFileSync(file, contents);
  return file;
}
/** A bound on every child these tests start synchronously: a `spawnSync` that never returns freezes the event
 *  loop, so no test timeout fires and the CI job hangs until it is cancelled. A stalled child fails its test instead. */
const SPAWN_TIMEOUT_MS = 30_000;

/** `plutil -p`, which prints every key and value, to compare what a patch did and did not change. */
function dump(file: string): string {
  const p = Bun.spawnSync(["plutil", "-p", file], { stdout: "pipe", stderr: "pipe", timeout: SPAWN_TIMEOUT_MS }); // spawn-exempt(test): reads a plist back
  return p.stdout.toString();
}

describe("the pinned texts", () => {
  test("the permission text and the minimum macOS are the ones the plan names", () => {
    expect(DICTATION_USAGE_TEXT).toBe("Agetor uses the microphone when you dictate into a text field. Audio stays on this Mac.");
    expect(DICTATION_MIN_OS).toBe("14.0");
    expect(USAGE_KEY).toBe("NSMicrophoneUsageDescription");
    expect(MIN_OS_KEY).toBe("LSMinimumSystemVersion");
    // The prompt must not be Electrobun's generic line, and must say where the audio goes.
    expect(DICTATION_USAGE_TEXT).not.toBe(ELECTROBUN_GENERIC_TEXT);
    expect(DICTATION_USAGE_TEXT).toContain("Audio stays on this Mac");
  });
});

describe("patchInfoPlist", () => {
  mac("replaces Electrobun's generic microphone text with ours, adds the minimum macOS, and leaves every other key alone", () => {
    const file = writePlist(electrobunPlist());
    const before = dump(file);
    expect(readPlistValues(file)).toEqual({ usageText: ELECTROBUN_GENERIC_TEXT, minOS: null });
    const result = patchInfoPlist(file);
    expect(result).toEqual({ usageText: DICTATION_USAGE_TEXT, minOS: DICTATION_MIN_OS });
    expect(readPlistValues(file)).toEqual({ usageText: DICTATION_USAGE_TEXT, minOS: DICTATION_MIN_OS });
    const after = dump(file);
    for (const kept of ['"CFBundleName" => "Agetor"', '"CFBundleVersion" => "1.2.4"', '"NSCameraUsageDescription" => "untouched camera text"']) {
      expect(before).toContain(kept);
      expect(after).toContain(kept);
    }
    expect(after).not.toContain(ELECTROBUN_GENERIC_TEXT);
  });

  mac("adds both keys to a plist that has neither (the entitlement-less case)", () => {
    const file = writePlist(electrobunPlist(null));
    expect(readPlistValues(file)).toEqual({ usageText: null, minOS: null });
    patchInfoPlist(file);
    expect(readPlistValues(file)).toEqual({ usageText: DICTATION_USAGE_TEXT, minOS: DICTATION_MIN_OS });
  });

  mac("replaces a wrong minimum macOS (an older one Electrobun or a template left) with 14.0", () => {
    const file = writePlist(plistXml(`  <key>${MIN_OS_KEY}</key>\n  <string>11.0</string>\n  <key>${USAGE_KEY}</key>\n  <string>old text</string>`));
    patchInfoPlist(file);
    expect(readPlistValues(file)).toEqual({ usageText: DICTATION_USAGE_TEXT, minOS: "14.0" });
  });

  mac("is idempotent: a second and a third run change nothing", () => {
    const file = writePlist(electrobunPlist());
    patchInfoPlist(file);
    const once = readFileSync(file);
    const onceDump = dump(file);
    patchInfoPlist(file);
    patchInfoPlist(file);
    expect(readFileSync(file).equals(once)).toBe(true);
    expect(dump(file)).toBe(onceDump);
    // and exactly one of each key remains
    expect(onceDump.split(USAGE_KEY).length - 1).toBe(1);
    expect(onceDump.split(MIN_OS_KEY).length - 1).toBe(1);
  });

  mac("keeps the file's format: a binary plist stays binary, an XML one stays XML", () => {
    const xml = writePlist(electrobunPlist());
    patchInfoPlist(xml);
    expect(readFileSync(xml, "utf8").startsWith("<?xml")).toBe(true);

    const bin = writePlist(electrobunPlist());
    expect(Bun.spawnSync(["plutil", "-convert", "binary1", bin], { timeout: SPAWN_TIMEOUT_MS }).exitCode).toBe(0); // spawn-exempt(test): builds a fixture
    expect(readFileSync(bin).subarray(0, 6).toString("latin1")).toBe("bplist");
    patchInfoPlist(bin);
    expect(readFileSync(bin).subarray(0, 6).toString("latin1")).toBe("bplist");
    expect(readPlistValues(bin)).toEqual({ usageText: DICTATION_USAGE_TEXT, minOS: DICTATION_MIN_OS });
  });

  mac("takes the text with characters XML must escape, and reads it back exactly", () => {
    const file = writePlist(electrobunPlist());
    const text = `Use <the> "mic" & 'more' é ✓`;
    expect(patchInfoPlist(file, { usageText: text, minOS: "15.2" })).toEqual({ usageText: text, minOS: "15.2" });
    expect(readPlistValues(file)).toEqual({ usageText: text, minOS: "15.2" });
  });

  mac("refuses (throws, never returns quietly) on a missing file", () => {
    const missing = path.join(tempRoot(), "Info.plist");
    expect(() => patchInfoPlist(missing)).toThrow("Info.plist not found");
    expect(() => readPlistValues(missing)).toThrow("Info.plist not found");
    expect(existsSync(missing)).toBe(false); // and does not create one
  });

  mac("refuses on a file that is not a plist, and leaves it as it was", () => {
    const garbage = "this is not a property list\n";
    const file = writePlist(garbage);
    expect(() => patchInfoPlist(file)).toThrow();
    expect(readFileSync(file, "utf8")).toBe(garbage);
    const empty = writePlist("");
    expect(() => patchInfoPlist(empty)).toThrow();
    expect(() => readPlistValues(empty)).toThrow("not a valid plist");
  });

  mac("refuses on a plist without the expected structure: a root array has no keys to set", () => {
    const array = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<array>\n  <string>a</string>\n</array>\n</plist>\n`;
    const file = writePlist(array);
    expect(() => patchInfoPlist(file)).toThrow(/plutil -replace/);
    const scalar = writePlist(`<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><string>hello</string></plist>\n`);
    expect(() => patchInfoPlist(scalar)).toThrow();
  });

  mac("refuses a directory where the plist should be", () => {
    const dir = tempRoot();
    expect(() => patchInfoPlist(dir)).toThrow();
  });

  mac("a corrupt plist is never read as 'the key is absent'", () => {
    const file = writePlist("<plist><dict><key>CFBundleName</key></plist>");
    expect(() => readPlistValues(file)).toThrow("not a valid plist");
  });
});

describe("resolveTargetPlist: which plist a hook run patches", () => {
  test("ELECTROBUN_WRAPPER_BUNDLE_PATH set means postWrap: the wrapper's plist, whatever else is set", () => {
    expect(resolveTargetPlist({ ELECTROBUN_WRAPPER_BUNDLE_PATH: "/w/Agetor.app", ELECTROBUN_BUILD_DIR: "/b" })).toBe("/w/Agetor.app/Contents/Info.plist");
  });
  test("otherwise postBuild: the one .app in the build folder", () => {
    expect(resolveTargetPlist({ ELECTROBUN_BUILD_DIR: "/b" }, () => ["Agetor.app"])).toBe("/b/Agetor.app/Contents/Info.plist");
  });
  test("an unknown build folder, or none or several .app bundles in it, throws", () => {
    expect(() => resolveTargetPlist({})).toThrow("ELECTROBUN_BUILD_DIR is not set");
    expect(() => resolveTargetPlist({ ELECTROBUN_BUILD_DIR: "/b" }, () => [])).toThrow("exactly one .app in /b, found 0");
    expect(() => resolveTargetPlist({ ELECTROBUN_BUILD_DIR: "/b" }, () => ["A.app", "B.app"])).toThrow("found 2");
  });
});

describe("runPatch and the command line", () => {
  mac("patches the inner app on postBuild and the wrapper on postWrap, each in its own Info.plist", () => {
    const root = tempRoot();
    const inner = path.join(root, "build", "Agetor.app", "Contents");
    const wrapper = path.join(root, "wrapper", "Agetor.app", "Contents");
    mkdirSync(inner, { recursive: true });
    mkdirSync(wrapper, { recursive: true });
    writeFileSync(path.join(inner, "Info.plist"), electrobunPlist());
    writeFileSync(path.join(wrapper, "Info.plist"), electrobunPlist());

    expect(runPatch({ ELECTROBUN_OS: "macos", ELECTROBUN_BUILD_DIR: path.join(root, "build") }, [])).toBe(path.join(inner, "Info.plist"));
    expect(readPlistValues(path.join(inner, "Info.plist")).minOS).toBe(DICTATION_MIN_OS);
    expect(readPlistValues(path.join(wrapper, "Info.plist")).minOS).toBeNull(); // postBuild never reaches the wrapper

    expect(runPatch({ ELECTROBUN_OS: "macos", ELECTROBUN_WRAPPER_BUNDLE_PATH: path.join(root, "wrapper", "Agetor.app") }, [])).toBe(path.join(wrapper, "Info.plist"));
    expect(readPlistValues(path.join(wrapper, "Info.plist"))).toEqual({ usageText: DICTATION_USAGE_TEXT, minOS: DICTATION_MIN_OS });
  });

  mac("a missing plist in the resolved .app fails the build (throws)", () => {
    const root = tempRoot();
    mkdirSync(path.join(root, "build", "Agetor.app", "Contents"), { recursive: true });
    expect(() => runPatch({ ELECTROBUN_OS: "macos", ELECTROBUN_BUILD_DIR: path.join(root, "build") }, [])).toThrow("Info.plist not found");
  });

  test("a non-macOS build quietly does nothing, and no file is touched or created", () => {
    const root = tempRoot();
    for (const os of ["linux", "win"]) {
      expect(runPatch({ ELECTROBUN_OS: os, ELECTROBUN_BUILD_DIR: path.join(root, "nowhere") }, [])).toBeNull();
    }
    expect(existsSync(path.join(root, "nowhere"))).toBe(false);
  });

  mac("an explicit path overrides the environment (even a non-macOS target), and more than one argument is a usage error", () => {
    const file = writePlist(electrobunPlist());
    expect(runPatch({ ELECTROBUN_OS: "linux" }, [file])).toBe(file);
    expect(readPlistValues(file).minOS).toBe(DICTATION_MIN_OS);
    expect(() => runPatch({}, [file, file])).toThrow("usage:");
  });

  mac("as a program: exit 0 on a good plist, and exit 1 with the reason on a bad one", () => {
    const run = (args: string[], env: Record<string, string> = {}) => {
      const p = Bun.spawnSync([process.execPath, SCRIPT, ...args], { stdout: "pipe", stderr: "pipe", env: { PATH: "/usr/bin:/bin", HOME: tempRoot(), ...env }, timeout: SPAWN_TIMEOUT_MS }); // spawn-exempt(test): runs a repo build script
      return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
    };
    const good = writePlist(electrobunPlist());
    const ok = run([good]);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain(`${MIN_OS_KEY}=14.0`);
    expect(readPlistValues(good).usageText).toBe(DICTATION_USAGE_TEXT);

    const missing = run([path.join(tempRoot(), "Info.plist")]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("Info.plist not found");

    const broken = writePlist("not a plist");
    expect(run([broken]).code).toBe(1);

    const noEnv = run([]);
    expect(noEnv.code).toBe(1);
    expect(noEnv.err).toContain("ELECTROBUN_BUILD_DIR is not set");
  });
});

// ------------------------------------------------------------------------- the entitlement and the hooks (electrobun.config.ts)

/** The rules the script's header relies on, applied to any config-shaped object so a broken copy can be shown to fail them. */
function entitlementProblems(config: { build: { mac: { entitlements?: Record<string, unknown> } } }): string[] {
  const problems: string[] = [];
  const ents = config.build.mac.entitlements ?? {};
  if (ents["com.apple.security.device.audio-input"] !== true) problems.push(`audio-input is ${JSON.stringify(ents["com.apple.security.device.audio-input"])}, not the boolean true`);
  const extra = Object.keys(ents).filter((k) => k !== "com.apple.security.device.audio-input");
  if (extra.length) problems.push(`unexpected entitlements: ${extra.join(", ")}`);
  if (Object.keys(ents).some((k) => /network|camera|files|address-book|location|apple-events/i.test(k))) problems.push("a network, camera or files entitlement leaked in");
  return problems;
}
function hookProblems(config: { scripts: Record<string, unknown>; build: { copy: Record<string, unknown> } }): string[] {
  const problems: string[] = [];
  for (const hook of ["postBuild", "postWrap"]) {
    const target = config.scripts[hook];
    if (target !== "scripts/patch-dictation-plist.ts") problems.push(`${hook} is ${JSON.stringify(target)}`);
    else if (!existsSync(path.join(REPO, target))) problems.push(`${hook} points at a missing script`);
  }
  if (config.build.copy["vendor/dictation"] !== "bin") problems.push("vendor/dictation is not copied to bin");
  return problems;
}

describe("electrobun.config.ts", () => {
  test("the microphone entitlement is the boolean true, and it is the only entitlement added", async () => {
    const config = (await import("../electrobun.config.ts")).default as unknown as Parameters<typeof entitlementProblems>[0];
    expect(entitlementProblems(config)).toEqual([]);
    expect(config.build.mac.entitlements).toEqual({ "com.apple.security.device.audio-input": true });
  });

  test("a broken copy fails the entitlement rules: a string value, a missing key, a network or camera entitlement", () => {
    const withEnts = (entitlements: Record<string, unknown>) => ({ build: { mac: { entitlements } } });
    expect(entitlementProblems(withEnts({ "com.apple.security.device.audio-input": "true" }))[0]).toContain('"true"');
    expect(entitlementProblems(withEnts({ "com.apple.security.device.audio-input": 1 }))).toHaveLength(1);
    expect(entitlementProblems(withEnts({}))[0]).toContain("undefined");
    expect(entitlementProblems(withEnts({ "com.apple.security.device.audio-input": true, "com.apple.security.network.client": true }))).toHaveLength(2);
    expect(entitlementProblems(withEnts({ "com.apple.security.device.audio-input": true, "com.apple.security.device.camera": true })).join()).toContain("leaked");
    expect(entitlementProblems(withEnts({ "com.apple.security.device.audio-input": true }))).toEqual([]);
  });

  test("both Electrobun hooks run this script, and the helper folder is copied into the app", async () => {
    const config = (await import("../electrobun.config.ts")).default as unknown as Parameters<typeof hookProblems>[0];
    expect(hookProblems(config)).toEqual([]);
  });

  test("a broken copy fails the hook rules: a missing hook, the wrong script, no helper copy", () => {
    const ok = { scripts: { postBuild: "scripts/patch-dictation-plist.ts", postWrap: "scripts/patch-dictation-plist.ts" }, build: { copy: { "vendor/dictation": "bin" } } };
    expect(hookProblems(ok)).toEqual([]);
    expect(hookProblems({ ...ok, scripts: { postBuild: ok.scripts.postBuild } })).toHaveLength(1);
    expect(hookProblems({ ...ok, scripts: { ...ok.scripts, postWrap: "scripts/patch-info-plist.ts" } })).toHaveLength(1);
    expect(hookProblems({ ...ok, scripts: { ...ok.scripts, postBuild: "scripts/no-such-script.ts" } })).toHaveLength(1);
    expect(hookProblems({ ...ok, build: { copy: {} } })).toHaveLength(1);
  });
});
