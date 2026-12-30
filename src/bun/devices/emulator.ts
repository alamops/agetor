// The Android emulators that run on this computer: finding them, starting one
// without a window and ending it (docs/architecture/devices.md#android).

import { mkdirSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { childEnv, coreSpawn } from "../core-spawn.ts";
import { dataDir } from "../db-path.ts";
import { readAccountFileText, readTextNoFollow } from "../no-follow.ts";
import { AdbShell } from "./adb-shell.ts";
import { type AndroidSdk, type Avd, findAndroidSdk, parseIni } from "./android-sdk.ts";
import { Grpc, GrpcError, int } from "./grpc.ts";

export const EMULATOR_SERVICE = "android.emulation.control.EmulatorController";

/** An emulator says in a file of the user's how it can be spoken to. */
interface Announced {
  avd: string;
  port: number;
  token: string | null;
  /** What `adb` calls it. */
  serial: string;
  /** Only its own way to prove who asks is taken, as when Android Studio starts it. From a command line without a flag for it, it takes a token too. */
  locked: boolean;
}

/** Where the emulator puts those files. */
export function announceFolders(platform: NodeJS.Platform, env: Record<string, string | undefined>, home: string, uid: number): string[] {
  const own = path.join(env.ANDROID_USER_HOME || path.join(home, ".android"), "avd", "running");
  if (platform === "darwin") return [path.join(home, "Library/Caches/TemporaryItems/avd/running"), own];
  if (platform === "win32") return [path.join(env.LOCALAPPDATA ?? path.join(home, "AppData", "Local"), "Temp", "avd", "running"), own];
  return [path.join(env.XDG_RUNTIME_DIR || `/run/user/${uid}`, "avd", "running"), own];
}

export function announcedIn(text: string): Announced | null {
  const ini = parseIni(text);
  const port = Number(ini["grpc.port"]);
  const avd = ini["avd.id"] || ini["avd.name"];
  if (!avd || !(port > 0 && port < 65536)) return null;
  const token = ini["grpc.token"] || null;
  return { avd, port, token, serial: `emulator-${ini["port.serial"]}`, locked: token === null && (ini["grpc.jwks"] !== undefined || ini["grpc.jwk_active"] !== undefined) };
}

function announced(): Announced[] {
  const folders = announceFolders(process.platform, { ...process.env, LOCALAPPDATA: process.env.LOCALAPPDATA ?? path.dirname(tmpdir()) }, homedir(), process.getuid?.() ?? 0);
  return folders.flatMap((folder) => {
    let files: string[];
    try {
      files = readdirSync(folder).filter((f) => /^pid_\d+\.ini$/.test(f));
    } catch {
      return [];
    }
    return files.flatMap((file) => {
      try {
        return announcedIn(readTextNoFollow(path.join(folder, file), { maxBytes: 64 * 1024 })) ?? [];
      } catch {
        return [];
      }
    });
  });
}

/** One that runs and answers. */
export interface Emulator {
  avd: string;
  serial: string;
  grpc: Grpc;
  /** For what its line can't. */
  shell: AdbShell;
  /** Agetor started it, and ends it: resolves when its program is gone. Null for somebody else's. */
  ended: Promise<unknown> | null;
}

export class EmulatorError extends Error {}

/** It runs, and takes orders only from those who started it. `serial`: for `adb`. */
export class LockedEmulator extends EmulatorError {
  constructor(readonly serial: string) {
    super("It runs already, started by Android Studio or a command, and can't be shown here. Close it there, and open it here again.");
  }
}

const NO_TOOLS = "Google's Android tools were not found on this computer.";

/** Those that answer. A file can be left from one that crashed. */
async function connect(sdk: AndroidSdk, { avd, port, token, serial }: Announced, ended: Emulator["ended"]): Promise<Emulator | null> {
  const grpc = new Grpc(port, EMULATOR_SERVICE, token);
  try {
    await grpc.call("getStatus");
    const shell = new AdbShell(sdk.adb, serial);
    void grpc.closed.then(() => shell.close());
    return { avd, serial, grpc, shell, ended };
  } catch {
    grpc.close();
    return null;
  }
}

/** The one of this name that answers and takes orders. */
async function reach(sdk: AndroidSdk, name: string, ended: Emulator["ended"]): Promise<Emulator | null> {
  for (const one of announced()) {
    const there = one.avd === name && !one.locked && (await connect(sdk, one, ended));
    if (there) return there;
  }
  return null;
}

/** Whether somebody is there, also one who refuses to talk. */
async function answers({ port }: Announced): Promise<boolean> {
  const grpc = new Grpc(port, EMULATOR_SERVICE, null);
  try {
    await grpc.call("getStatus");
    return true;
  } catch (e) {
    return !(e instanceof GrpcError && e.code === 14);
  } finally {
    grpc.close();
  }
}

/** Names of those that run, whoever started them. */
export const runningAvds = (): Set<string> => new Set(announced().map((a) => a.avd));

/** What its program says, from its last start. */
export const logOf = (avd: string): string => path.join(dataDir, "devices", `${avd}.log`);

/** What an emulator that didn't start said about it. */
export function whyNot(log: string): string {
  const lines = log.split(/\r?\n/).map((l) => l.replace(/^\S+\s*\|\s*/, "").trim()).filter(Boolean);
  const said = log.split(/\r?\n/).filter((l) => /^(ERROR|FATAL|PANIC)\b/.test(l)).map((l) => l.replace(/^(ERROR|FATAL|PANIC)\s*[|:]?\s*/, "").trim());
  return (said.at(-1) ?? lines.at(-1) ?? "It ended at once.").slice(0, 500);
}

/** It ends by itself when nobody spoke to it for this long, so that none is left behind by a core that crashed. */
const IDLE_S = 300;
const KEEP_MS = 60_000;
/** `leftMs`: for one that ends to be gone. What a crash left looks the same. A test waits less. */
export const patience = { startMs: 60_000, leftMs: 10_000 };

export function emulatorArgs(avd: string, platform: NodeJS.Platform, env: Record<string, string | undefined>): string[] {
  // Hidden, it still draws with the computer's graphics card. That needs a desktop.
  const unseen = platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY ? "-no-window" : "-qt-hide-window";
  return ["-avd", avd, unseen, "-no-audio", "-grpc-use-token", "-idle-grpc-timeout", String(IDLE_S)];
}

const wanted = new Map<string, Promise<Emulator>>();
/** Those that were told to end and still write down their state. Until then the device can't start again. */
const ending = new Map<string, Promise<unknown>>();

/** The one that runs a device, started now when there is none. */
export function emulatorOf(avd: Avd): Promise<Emulator> {
  let got = wanted.get(avd.name);
  if (!got) {
    got = open(avd);
    wanted.set(avd.name, got);
    const forget = () => {
      if (wanted.get(avd.name) === got) wanted.delete(avd.name);
    };
    got.then((e) => e.grpc.closed.then(forget), forget);
  }
  return got;
}

async function open(avd: Avd): Promise<Emulator> {
  const { name } = avd;
  const sdk = findAndroidSdk();
  if (!sdk) throw new EmulatorError(NO_TOOLS);
  await ending.get(name);
  for (const until = Date.now() + patience.leftMs; Date.now() < until; await Bun.sleep(300)) {
    const there = await reach(sdk, name, started.get(name)?.exited ?? null);
    if (there) return keep(there);
    const those = announced().filter((a) => a.avd === name);
    for (const one of those) if (one.locked && (await answers(one))) throw new LockedEmulator(one.serial);
    if (those.length === 0) break;
  }
  return keep(await start(sdk, avd));
}

/** So that it doesn't take itself for left behind. */
function keep(emulator: Emulator): Emulator {
  if (!emulator.ended) return emulator;
  const again = setInterval(() => void emulator.grpc.call("getStatus").catch((e: GrpcError) => e.code === 14 && emulator.grpc.close()), KEEP_MS);
  void emulator.grpc.closed.then(() => clearInterval(again));
  return emulator;
}

/** Those Agetor started, by the device: one that took too long to answer may still come, and is Agetor's then. */
const started = new Map<string, Bun.Subprocess>();

async function start(sdk: AndroidSdk, { name, home }: Avd): Promise<Emulator> {
  const log = logOf(name);
  mkdirSync(path.dirname(log), { recursive: true, mode: 0o700 });
  const late = started.get(name);
  if (!late) await Bun.write(log, "", { mode: 0o600 });
  const proc = late ?? coreSpawn([sdk.emulator, ...emulatorArgs(name, process.platform, process.env), ...(home ? ["-no-snapshot"] : [])], {
    stdio: ["ignore", Bun.file(log), Bun.file(log)],
    env: childEnv({ ANDROID_HOME: sdk.home, ANDROID_SDK_ROOT: sdk.home, ...(home && { ANDROID_AVD_HOME: home }) }),
  });
  started.set(name, proc);
  void proc.exited.then(() => started.get(name) === proc && started.delete(name));
  for (const until = Date.now() + patience.startMs; Date.now() < until; await Bun.sleep(300)) {
    const there = await reach(sdk, name, proc.exited);
    if (there) return there;
    if (proc.exitCode !== null) throw new EmulatorError(whyNot(await readLog(log)));
  }
  void endLate(sdk, name, proc).catch(() => {});
  throw new EmulatorError(whyNot(await readLog(log)));
}

/** It was given up, and comes after all: nobody waits for it, unless somebody asked for it again. */
async function endLate(sdk: AndroidSdk, name: string, proc: Bun.Subprocess): Promise<void> {
  for (await Bun.sleep(1000); proc.exitCode === null && !wanted.has(name); await Bun.sleep(1000)) {
    const there = await reach(sdk, name, proc.exited);
    if (there) return wanted.has(name) ? there.grpc.close() : endEmulator(there);
  }
}

async function readLog(log: string): Promise<string> {
  try {
    return readAccountFileText(log, 4 * 1024 * 1024);
  } catch {
    return "";
  }
}

/** The number for "end properly", in its `VmRunState`. It keeps its state for the next start. */
const SHUTDOWN = 5;

/** End it, if Agetor started it. Resolves when it was told. */
export async function endEmulator({ avd, grpc, ended }: Emulator): Promise<void> {
  if (!ended) return grpc.close();
  ending.set(avd, ended);
  void ended.then(() => ending.get(avd) === ended && ending.delete(avd));
  await grpc.call("setVmState", int(1, SHUTDOWN)).catch(() => {});
  grpc.close();
}
