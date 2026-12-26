// How an agent's hand gets to a device: agent-device, an open source program
// that reads a screen as text and taps by name, on iOS through Apple's own
// test system (docs/architecture/devices.md#agents). Agetor runs its command
// line; a process of its own stays behind that and holds the devices.

import { mkdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { DevicePlatform } from "../../shared/device.ts";
import { childEnv, coreSpawn } from "../core-spawn.ts";
import { dataDir } from "../db-path.ts";
import { findAndroidSdk } from "./android-sdk.ts";
import { fetchAsNode } from "./node-fetch.ts";
import type { RunningDevice } from "./running.ts";
import { ToolMissing, toolScript } from "./tools.ts";

/** What it keeps. Only its notes of who has which device are in the user's home, where one they use themselves looks for them. */
const home = path.join(dataDir, "devices", "agent-device");

/** What it said when it could not do something. */
export class DeviceError extends Error {
  /** `isUntold`: the app that taps on iOS was not up yet, so nothing was done and it may be asked again. */
  constructor(message: string, readonly code: string, readonly reason: string, readonly isUntold = false) {
    super(message);
  }
}

export type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

function env(script: string): ReturnType<typeof childEnv> {
  const sdk = findAndroidSdk();
  return childEnv({
    AGENT_DEVICE_HOME: home,
    AGENT_DEVICE_STATE_DIR: path.join(home, "state"),
    AGENT_DEVICE_NO_UPDATE_NOTIFIER: "1",
    AGENT_DEVICE_NO_CLOUD_RECEIPTS: "1",
    // With a folder that was chosen for it, Xcode makes the app that taps. Else a finished one would be fetched.
    // Only in this folder of its own does agent-device make it again when something is wrong with it.
    AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH: path.join(path.dirname(path.dirname(realpathSync(script))), ".tmp", "runner"),
    // The Bun of the app for the Mac is the one that says it otherwise.
    ...(process.platform === "darwin" && fetchAsNode(home)),
    ...(sdk && { ANDROID_HOME: sdk.home, PATH: [path.dirname(sdk.adb), process.env.PATH].filter(Boolean).join(path.delimiter) }),
  });
}

/** On a slow or busy Mac the app that taps on iOS is not always up in the time agent-device gives it. */
async function run(args: [string, ...string[]], more?: { input?: string; ms?: number }): Promise<Json> {
  for (let left = 2; ; left--) {
    try {
      return await runOnce(args, more);
    } catch (e) {
      if (!left || !(e instanceof DeviceError) || !e.isUntold) throw e;
    }
  }
}

/** `input`: what must not be seen in the list of processes. Behind a `--` in `args` nothing is taken for an option. */
async function runOnce([command, ...args]: [string, ...string[]], { input, ms }: { input?: string; ms?: number } = {}): Promise<Json> {
  const script = toolScript("agent-device");
  if (!script) throw new ToolMissing("agent-device");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  // It reads `agent-device.json` of the folder it is started in. A repository's is not for this one.
  const proc = coreSpawn([process.execPath, script, command, "--json", ...args], { cwd: home, env: env(script), stdio: [input === undefined ? "ignore" : new Blob([input]), "pipe", "pipe"], ...(ms && { timeout: ms }) });
  const [out, err] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), new Response(proc.stderr as ReadableStream).text(), proc.exited]);
  let said: unknown;
  try {
    said = JSON.parse(out.slice(Math.max(0, out.indexOf("{"))));
  } catch {
    throw new DeviceError((err || out).trim().split("\n").at(-1)?.slice(0, 500) || "agent-device did not answer", "", "");
  }
  if (!isRecord(said)) throw new DeviceError("agent-device did not answer", "", "");
  if (said.success === true) return isRecord(said.data) ? said.data : {};
  const e = isRecord(said.error) ? said.error : {};
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  const details = isRecord(e.details) ? e.details : {};
  const isUntold = details.dispatched === "no" && /^(iOS runner was already restarted|Runner did not accept connection)/.test(text(e.message));
  throw new DeviceError([text(e.message), text(e.hint)].filter(Boolean).join(" ").slice(0, 1500) || "it failed", text(e.code), text(details.reason), isUntold);
}

// ── a device in use ─────────────────────────────────────────────────────────

/** The way to one device, for as long as it runs. */
export interface Hand {
  /** Run a command on it. */
  do(args: [command: string, ...string[]], more?: { input?: string; ms?: number }): Promise<Json>;
  /** Somebody else uses it for a while. */
  letGo(): Promise<void>;
}

const hands = new WeakMap<RunningDevice, Hand>();
let count = 0;

export function handOf(device: RunningDevice, platform: DevicePlatform): Hand {
  let hand = hands.get(device);
  if (!hand) {
    // A name nobody else has, also not one an earlier core left.
    const session = `d${process.pid}-${++count}`;
    const at = ["--platform", platform, ...(platform === "ios" ? ["--udid", device.name] : ["--serial", device.name]), "--session", session];
    let used = false;
    let app = "";
    hand = {
      do: async ([command, ...args], more) => {
        used = true;
        try {
          const done = await run([command, ...at, ...args], more);
          if (command === "open" && args[0] && !/^(--|[a-z][\w+.-]*:)/i.test(args[0])) app = args[0];
          return done;
        } catch (e) {
          // The process behind it ended, as it does when nobody needs it for some minutes. What is on the device is still there.
          if (!(e instanceof DeviceError) || e.code !== "SESSION_NOT_FOUND" || command === "open") throw e;
          await run(["open", ...at, ...(app ? [app] : []), "--no-snapshot"]);
          if (app) await run(["logs", ...at, "start"]).catch(() => {});
          return run([command, ...at, ...args], more);
        }
      },
      async letGo() {
        if (used) await run(["close", "--session", session], { ms: 30_000 }).catch(() => {});
        used = false;
      },
    };
    // Or it would keep the next one of that name for this session.
    const mine = hand;
    void device.gone.then(() => mine.letGo());
    hands.set(device, hand);
  }
  return hand;
}

/** iOS is tapped by a small app of its own, which Xcode builds here once. That takes minutes. */
let built: Promise<unknown> | null = null;
export function readyFor(platform: DevicePlatform): Promise<unknown> {
  if (platform !== "ios") return Promise.resolve();
  built ??= run(["prepare", "ios-runner", "--build-only", "--platform", "ios", "--timeout", "900000"]);
  built.catch(() => (built = null));
  return built;
}

/** End the process that holds the devices, if there is one. After a crash it goes on for some minutes. */
export async function stopAgentDevice(): Promise<void> {
  if (!toolScript("agent-device") || !statSync(path.join(home, "state"), { throwIfNoEntry: false })) return;
  await run(["daemon", "stop", "--clean"], { ms: 20_000 }).catch(() => {});
}
