// Apple's simulators on this Mac, through Xcode's own `simctl`
// (docs/architecture/devices.md#ios).

import { mkdirSync, readdirSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { Device } from "../../shared/device.ts";
import { childEnv, coreSpawn } from "../core-spawn.ts";
import { dataDir } from "../db-path.ts";
import { readTextNoFollow } from "../no-follow.ts";

export class SimctlError extends Error {}

/** `xcrun` is on every Mac. A test has another one. */
const xcrun = (): string => (process.env.NODE_ENV === "test" || process.env.AGETOR_E2E_HARNESS_SEAMS === "1" ? process.env.AGETOR_XCRUN_BIN : undefined) ?? "/usr/bin/xcrun";

/** Whether this computer can have iPhones at all. */
export const isMac = (): boolean => process.platform === "darwin" || xcrun() !== "/usr/bin/xcrun";

/** Whether any was made on this Mac: each has a folder. Xcode makes some when it is first used. */
export function hasSimulators(folder = path.join(homedir(), "Library", "Developer", "CoreSimulator", "Devices")): boolean {
  try {
    return readdirSync(folder).some((name) => UDID.test(name));
  } catch {
    return false;
  }
}

export async function runTool(args: string[], input?: string): Promise<string> {
  // An app that was opened from the Finder has no language, and text would come as another one's letters.
  const proc = coreSpawn(args, { env: childEnv({ LC_ALL: "en_US.UTF-8" }), stdio: [input === undefined ? "ignore" : new Blob([input]), "pipe", "pipe"] });
  const [out, err, code] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), new Response(proc.stderr as ReadableStream).text(), proc.exited]);
  if (code !== 0) throw new SimctlError((err || out).trim().split("\n").at(-1)?.slice(0, 500) || `${args[1] ?? args[0]} ended with ${code}`);
  return out;
}

export const simctl = (args: string[], input?: string): Promise<string> => runTool([xcrun(), "simctl", ...args], input);

// ── its clipboard ───────────────────────────────────────────────────────────

/** Since iOS 27 `simctl` says yes and does nothing, and an older Xcode's `devicectl` can't do it. */
const CLIPBOARDS: ((verb: "copy" | "paste", udid: string, input?: string) => Promise<string>)[] = [
  (verb, udid, input) => runTool([xcrun(), "devicectl", "device", "pasteboard", verb, "--device", udid, "--timeout", "10", "--quiet"], input),
  (verb, udid, input) => simctl([verb === "copy" ? "pbcopy" : "pbpaste", udid], input),
];

/** Neither its yes nor its no is to be believed: a slow Mac says it took too long, and has done it. What can be read again is there. */
export async function setClipboard(udid: string, text: string): Promise<void> {
  let why = "";
  for (let tries = 0; tries < 3; tries++) {
    if (tries) await Bun.sleep(500);
    for (const clipboard of CLIPBOARDS) {
      const failed = (e: Error) => ((why = e.message), null);
      await clipboard("copy", udid, text).catch(failed);
      if ((await clipboard("paste", udid).catch(failed)) === text) return;
    }
  }
  console.warn(`[agetor:devices] the clipboard of a simulator did not take a text: ${why || "it held another one"}`);
  throw new SimctlError("its clipboard did not take the text");
}

export async function clipboardOf(udid: string): Promise<string> {
  for (const clipboard of CLIPBOARDS) {
    const got = await clipboard("paste", udid).catch(() => "");
    if (got) return got;
  }
  return "";
}

export interface Simulator extends Device {
  udid: string;
  /** Apple's name for the model, like `com.apple.CoreSimulator.SimDeviceType.iPhone-17`. */
  type: string;
  /** And for its system. */
  runtime: string;
  /** When it was started last. */
  booted: string | null;
}

interface Listed {
  devices: Record<string, { udid: string; name: string; state: string; isAvailable?: boolean; deviceTypeIdentifier?: string; lastBootedAt?: string }[]>;
}

/** The iPhones and iPads of `simctl list devices -j`, those that run first and then the newest system first. */
export function simulatorsIn(listed: Listed): Simulator[] {
  return Object.entries(listed.devices)
    .flatMap(([runtime, devices]) => {
      const version = /\.iOS-([\d-]+)$/.exec(runtime)?.[1]?.replaceAll("-", ".");
      if (!version) return [];
      return devices
        .filter((d) => d.isAvailable !== false)
        .map((d): Simulator => ({ id: `ios:${d.udid}`, udid: d.udid, name: d.name, os: `iOS ${version}`, running: d.state !== "Shutdown", type: d.deviceTypeIdentifier ?? "", runtime, booted: d.lastBootedAt ?? null }));
    })
    .sort((a, b) => Number(b.running) - Number(a.running) || b.os.localeCompare(a.os, "en", { numeric: true }));
}

export const listSimulators = async (): Promise<Simulator[]> => simulatorsIn(JSON.parse(await simctl(["list", "devices", "available", "-j"])) as Listed).filter((d) => !fresh.has(d.udid));

/** How many pixels of its glass are one point. Apple writes it down with the model. */
export async function scaleOf(type: string): Promise<number> {
  try {
    const { devicetypes } = JSON.parse(await simctl(["list", "devicetypes", "-j"])) as { devicetypes: { identifier: string; bundlePath: string }[] };
    const { bundlePath } = devicetypes.find((t) => t.identifier === type)!;
    const scale = Number(await runTool(["/usr/bin/plutil", "-extract", "mainScreenScale", "raw", "-o", "-", path.join(bundlePath, "Contents/Resources/profile.plist")]));
    if (scale > 0) return scale;
  } catch {
    /* as below */
  }
  return type.includes("iPad") ? 2 : 3;
}

// ── those Agetor started ────────────────────────────────────────────────────

// A simulator goes on without the program that started it. So which they are is kept on the disk, and what a crash left
// running is ended by the next core.

const note = path.join(dataDir, "devices", "simulators.json");
/** Each with when Xcode says it was started, which tells it from one the user started since. */
const ours = new Map<string, string | null>();
/** Of those, the ones that are deleted afterwards. */
const fresh = new Set<string>();

let writing: Promise<void> = Promise.resolve();

/** One after the other: two can start or end at the same moment. */
const remember = (): Promise<void> =>
  (writing = writing.then(async () => {
    mkdirSync(path.dirname(note), { recursive: true, mode: 0o700 });
    await writeFile(`${note}.new`, JSON.stringify([...ours].map(([udid, booted]) => ({ udid, fresh: fresh.has(udid), booted }))), { mode: 0o600 });
    await rename(`${note}.new`, note);
  }).catch((e: Error) => console.warn(`[agetor:devices] which simulators run was not written down: ${e.message}`)));

const UDID = /^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/i;

async function shutDown(udid: string, andDelete: boolean): Promise<void> {
  await simctl(["shutdown", udid]).catch(() => {});
  if (andDelete) await simctl(["delete", udid]).catch(() => {});
}

/** End what an earlier core started and could not end. */
export async function endLeftSimulators(): Promise<void> {
  let left: { udid: string; fresh: boolean; booted: unknown }[];
  try {
    left = (JSON.parse(readTextNoFollow(note, { maxBytes: 64 * 1024 })) as { udid: unknown; fresh: unknown; booted?: unknown }[]).flatMap(({ udid, fresh, booted }) => (typeof udid === "string" && UDID.test(udid) ? [{ udid, fresh: fresh === true, booted }] : []));
  } catch {
    return;
  }
  const now = left.length ? await listSimulators().catch(() => []) : [];
  for (const { udid, fresh, booted } of left) {
    if (ours.has(udid)) continue;
    // Started again since, by the user: it is theirs.
    const isTheirs = !fresh && typeof booted === "string" && now.some((d) => d.udid === udid && d.running && d.booted !== null && d.booted !== booted);
    if (!isTheirs) await shutDown(udid, fresh);
  }
  await remember();
}

/** One of the same model and system, with nothing on it. */
export async function createSimulator({ name, type, runtime }: Simulator): Promise<string> {
  const udid = (await simctl(["create", `Fresh ${name}`, type, runtime])).trim().split("\n").at(-1)!;
  if (!UDID.test(udid)) throw new SimctlError(`Xcode did not make a new ${name}.`);
  ours.set(udid, null);
  fresh.add(udid);
  await remember();
  return udid;
}

/** Start it. Resolves when it can be seen, long before its system has started. */
export async function bootSimulator(udid: string): Promise<void> {
  ours.set(udid, null);
  await remember();
  try {
    await simctl(["boot", udid]);
  } catch (e) {
    // Somebody was faster, and it is theirs.
    if (/current state: Boot/i.test((e as Error).message)) {
      ours.delete(udid);
      return remember();
    }
    await endSimulator(udid);
    throw e;
  }
  const { devices } = JSON.parse(await simctl(["list", "devices", "available", "-j"]).catch(() => `{"devices":{}}`)) as Listed;
  const booted = Object.values(devices).flat().find((d) => d.udid === udid)?.lastBootedAt;
  if (!booted || !ours.has(udid)) return;
  ours.set(udid, booted);
  await remember();
}

export const hasStarted = (udid: string): Promise<unknown> => simctl(["bootstatus", udid]);

const ending = new Map<string, Promise<void>>();

/** Resolves once one that is on its way down is there. */
export const simulatorEnded = async (udid: string): Promise<void> => ending.get(udid);

/** End it, if Agetor started it. */
export function endSimulator(udid: string): Promise<void> {
  if (!ours.has(udid)) return Promise.resolve();
  let end = ending.get(udid);
  if (!end) {
    end = shutDown(udid, fresh.has(udid)).then(() => {
      ours.delete(udid);
      fresh.delete(udid);
      return remember();
    }).finally(() => ending.delete(udid));
    ending.set(udid, end);
  }
  return end;
}
