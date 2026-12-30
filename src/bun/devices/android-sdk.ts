// Google's Android tools on this computer and the devices set up in them
// (docs/architecture/devices.md#android). It only reads: what is missing is
// for the user to install.

import { readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { readAccountFileText } from "../no-follow.ts";

export interface AndroidSdk {
  home: string;
  emulator: string;
  adb: string;
}

type Env = Record<string, string | undefined>;

const isFile = (file: string): boolean => statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;

/** Where Android Studio and the usual installers put it, after what the environment says. */
export function sdkCandidates(platform: NodeJS.Platform, env: Env, home: string): string[] {
  const usual =
    platform === "darwin"
      ? [path.posix.join(home, "Library/Android/sdk"), "/opt/homebrew/share/android-commandlinetools", "/usr/local/share/android-commandlinetools"]
      : platform === "win32"
        ? [env.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, "Android", "Sdk") : ""]
        : [path.posix.join(home, "Android/Sdk"), "/usr/lib/android-sdk", "/opt/android-sdk"];
  // `<sdk>/platform-tools/adb`, also behind a link.
  const onPath = ["emulator", "adb"].flatMap((command) => {
    const bin = env.PATH ? Bun.which(command, { PATH: env.PATH }) : null;
    try {
      return bin ? [path.dirname(path.dirname(realpathSync(bin)))] : [];
    } catch {
      return [];
    }
  });
  return [env.ANDROID_HOME ?? "", env.ANDROID_SDK_ROOT ?? "", ...usual, ...onPath].filter(Boolean);
}

export function findAndroidSdk(env: Env = process.env): AndroidSdk | null {
  const exe = process.platform === "win32" ? ".exe" : "";
  for (const home of sdkCandidates(process.platform, env, homedir())) {
    const sdk = { home, emulator: path.join(home, "emulator", `emulator${exe}`), adb: path.join(home, "platform-tools", `adb${exe}`) };
    if (isFile(sdk.emulator) && isFile(sdk.adb)) return sdk;
  }
  return null;
}

/** Whether there are Android tools without the emulator, which is a part of its own. */
export const hasSdkWithoutEmulator = (env: Env = process.env): boolean =>
  sdkCandidates(process.platform, env, homedir()).some((home) => statSync(path.join(home, "platform-tools"), { throwIfNoEntry: false })?.isDirectory());

/** A device as it is set up. */
export interface Avd {
  /** What the tools call it: letters, digits, `.`, `_` and `-`. */
  name: string;
  title: string;
  os: string;
  /** Its screen upright, in its own pixels, and how many of them are one inch. */
  width: number;
  height: number;
  density: number;
  /** Made without saying which phone it is like: small, and not what somebody means who names none. */
  isPlain?: true;
  /** Where its files are. */
  folder: string;
  /** Where its name is looked up, when that isn't where the user's are. */
  home?: string;
}

export function parseIni(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf("=");
    if (at > 0) out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}

/** Android 13 is API 33, and since then they go up together. */
export function androidVersion(api: number): string {
  const older: Record<number, string> = { 32: "12L", 31: "12", 30: "11", 29: "10", 28: "9", 27: "8.1", 26: "8", 25: "7.1", 24: "7" };
  return `Android ${api >= 33 ? Math.floor(api) - 20 : older[api] ?? `(API ${api})`}`;
}

/** Watches, televisions and cars have tools of their own. */
const NOT_FOR_HANDS = /wear|tv|automotive|xr/;

export function avdFrom(name: string, config: Record<string, string>): Omit<Avd, "folder"> | null {
  const api = Number(/android-(\d+)/.exec(config["image.sysdir.1"] ?? config.target ?? "")?.[1]);
  // Its file may have no size, and the emulator takes this one.
  const isBare = config["image.sysdir.1"] !== undefined && config["hw.lcd.width"] === undefined && config["hw.lcd.height"] === undefined;
  const [width, height, density] = (isBare ? [320, 640, config["hw.lcd.density"] ?? 160] : [config["hw.lcd.width"], config["hw.lcd.height"], config["hw.lcd.density"]]).map(Number) as [number, number, number];
  const isPlain = width === 320 && height === 640;
  if (!(width > 0 && height > 0) || NOT_FOR_HANDS.test(`${config["tag.id"] ?? ""} ${config["image.sysdir.1"] ?? ""}`)) return null;
  return { name, title: config["avd.ini.displayname"] || name.replaceAll("_", " "), os: api ? androidVersion(api) : "Android", width, height, density: density > 0 ? density : 420, ...(isPlain && { isPlain }) };
}

export function avdFolder(env: Env = process.env, home = homedir()): string {
  if (env.ANDROID_AVD_HOME) return env.ANDROID_AVD_HOME;
  return path.join(env.ANDROID_USER_HOME || path.join(home, ".android"), "avd");
}

export const MAX_INI = 64 * 1024;

/** The devices somebody made, with Android Studio or by hand. */
export function listAvds(folder = avdFolder()): Avd[] {
  let files: string[];
  try {
    files = readdirSync(folder);
  } catch {
    return [];
  }
  return files
    .filter((f) => /^[\w.-]+\.ini$/.test(f))
    .flatMap((file) => {
      const name = file.slice(0, -4);
      // Its folder is beside it unless somebody moved it.
      const beside = path.join(folder, `${name}.avd`);
      try {
        const at = isFile(path.join(beside, "config.ini")) ? beside : parseIni(readAccountFileText(path.join(folder, file), MAX_INI)).path;
        const avd = at && avdFrom(name, parseIni(readAccountFileText(path.join(at, "config.ini"), MAX_INI)));
        return avd ? [{ ...avd, folder: at }] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => Number(a.isPlain ?? false) - Number(b.isPlain ?? false) || a.title.localeCompare(b.title));
}
