// Google's Android tools and Xcode for a test, with two phones each: stand-ins
// (src/bun/fixtures/devices/), never a device of the computer.

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const FIXTURES = path.join(import.meta.dirname, "bun", "fixtures", "devices");

export interface Planted<Env> {
  env: Env;
  /** What was done with it, a line each. */
  done(): string[];
}

const linesOf = (file: string): string[] => {
  try {
    return readFileSync(file, "utf8").trimEnd().split("\n");
  } catch {
    return [];
  }
};

function script(file: string, line: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${line}\n`);
  chmodSync(file, 0o755);
}

/** They are shell scripts, so there are none for Windows. */
export const canPlantDevices = process.platform !== "win32";

export function plantAndroid(folder: string, bun = process.execPath): Planted<{ ANDROID_HOME: string; ANDROID_USER_HOME: string; AGETOR_XCRUN_BIN?: string }> {
  // A Mac's own simulators are none of the test's either, and to ask for them can take it half a minute the first time.
  const none = path.join(folder, "xcrun");
  if (process.platform === "darwin") script(none, `echo '{"devices":{},"devicetypes":[]}'`);
  const env = { ANDROID_HOME: path.join(folder, "sdk"), ANDROID_USER_HOME: path.join(folder, "android"), ...(process.platform === "darwin" && { AGETOR_XCRUN_BIN: none }) };
  const bin = path.join(env.ANDROID_USER_HOME, "bin");
  script(path.join(env.ANDROID_HOME, "emulator", "emulator"), `exec "${bun}" "${path.join(FIXTURES, "android.ts")}" "$@"`);
  // The shell of the phone is this computer's, with an `input` that writes down what it was to do.
  script(path.join(env.ANDROID_HOME, "platform-tools", "adb"), `PATH="${bin}:$PATH" exec /bin/sh`);
  const log = path.join(env.ANDROID_USER_HOME, "done.log");
  script(path.join(bin, "input"), `echo "$*" >> "${log}"`);
  // It says what it was told last, for `cmd uimode night` and for `settings get system font_scale`.
  script(path.join(bin, "cmd"), `f="${bin}/night"; if [ -n "$3" ]; then echo "$3" > "$f"; echo "cmd $*" >> "${log}"; fi; echo "Night mode: $(cat "$f" 2>/dev/null || echo no)"`);
  script(path.join(bin, "settings"), `f="${bin}/$3"; if [ "$1" = put ]; then echo "$4" > "$f"; echo "settings $*" >> "${log}"; else cat "$f" 2>/dev/null || echo null; fi`);
  // What is on its screen, when it stands: the button and a field somebody typed in.
  const node = (type: string, bounds: string, more: Record<string, string>, inside = "") => {
    const all = { text: "", "resource-id": "", class: type, package: "com.acme.shop", "content-desc": "", clickable: "false", enabled: "true", password: "false", ...more, bounds };
    return `<node ${Object.entries(all).map(([name, value]) => `${name}="${value}"`).join(" ")}${inside ? `>${inside}</node>` : " />"}`;
  };
  const screen = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${node("android.widget.FrameLayout", "[0,0][720,1600]", {}, [
    node("android.view.View", "[100,200][500,400]", { "resource-id": "com.acme.shop:id/pay", clickable: "true" }, node("android.widget.TextView", "[200,260][400,340]", { text: "Pay $54.00" })),
    node("android.widget.EditText", "[60,1000][660,1100]", { "resource-id": "com.acme.shop:id/name", text: "Ann Lee", hint: "Name" }),
  ].join(""))}</hierarchy>`;
  writeFileSync(path.join(bin, "screen.xml"), screen);
  script(path.join(bin, "uiautomator"), `cp "${bin}/screen.xml" "$2"`);
  const avds = { Test_Phone: ["Test Phone", 36], Broken: ["Broken Phone", 34], Test_Watch: ["Test Watch", 34] } as const;
  for (const [name, [title, api]] of Object.entries(avds)) {
    const avd = path.join(env.ANDROID_USER_HOME, "avd", `${name}.avd`);
    mkdirSync(avd, { recursive: true });
    writeFileSync(path.join(env.ANDROID_USER_HOME, "avd", `${name}.ini`), `avd.ini.encoding=UTF-8\npath=${avd}\ntarget=android-${api}\n`);
    writeFileSync(path.join(avd, "config.ini"), `avd.ini.displayname=${title}\nhw.lcd.width=720\nhw.lcd.height=1600\nhw.lcd.density=320\nimage.sysdir.1=system-images/android-${api}/${name.endsWith("Watch") ? "android-wear" : "google_apis"}/arm64-v8a/\n`);
  }
  return { env, done: () => linesOf(path.join(env.ANDROID_USER_HOME, "done.log")) };
}

export const TEST_IPHONE = "11111111-2222-4333-8444-555555555555";
export const BROKEN_IPHONE = "99999999-2222-4333-8444-555555555555";

export interface PlantedIos extends Planted<{ AGETOR_XCRUN_BIN: string }> {
  /** Put serve-sim where Agetor has it after its download. `broken`: as with an Xcode it doesn't know. */
  plantTool(dataDir: string, broken?: boolean): void;
}

export function plantIos(folder: string, bun = process.execPath): PlantedIos {
  const fake = path.join(FIXTURES, "ios.ts");
  const xcrun = path.join(folder, "xcrun");
  script(xcrun, `exec "${bun}" "${fake}" "${folder}" xcrun "$@"`);
  const ui = { appearance: "light", content_size: "large" };
  const devices = [
    { udid: TEST_IPHONE, name: "Test iPhone", runtime: "iOS-26-5", type: "iPhone-17", state: "Shutdown", ui },
    { udid: BROKEN_IPHONE, name: "Broken iPhone", runtime: "iOS-18-6", type: "iPhone-16", state: "Shutdown", ui },
  ];
  writeFileSync(path.join(folder, "state.json"), JSON.stringify({ devices, clipboard: "" }));
  return {
    env: { AGETOR_XCRUN_BIN: xcrun },
    done: () => linesOf(path.join(folder, "done.log")),
    plantTool: (dataDir, broken) => {
      const file = path.join(dataDir, "devices", "tools", "serve-sim-0.1.50", "dist", "serve-sim.js");
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, broken ? `console.error("Symbol not found: _SimScreen");\nprocess.exit(1);\n` : `process.argv.splice(2, 0, ${JSON.stringify(folder)}, "serve-sim");\nawait import(${JSON.stringify(fake)});\n`);
    },
  };
}

/** Put a stand-in for agent-device where Agetor has it after its download. What is said to it is written down in `folder`. */
export function plantAgentDevice(folder: string, dataDir: string): { done(): string[] } {
  mkdirSync(folder, { recursive: true });
  const file = path.join(dataDir, "devices", "tools", "agent-device-0.22.15", "bin", "agent-device.mjs");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `process.argv.splice(2, 0, ${JSON.stringify(folder)});\nawait import(${JSON.stringify(path.join(FIXTURES, "agent-device.ts"))});\n`);
  return { done: () => linesOf(path.join(folder, "done.log")) };
}
