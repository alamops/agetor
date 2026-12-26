// The devices on this computer, and who uses them: one starts when somebody
// looks at it and ends when nobody does (docs/architecture/devices.md).

import { type ChosenDevice, DEVICE_LIMIT_PREF, type Device, type DeviceId, type DevicePlatform, type DeviceSettings, type DevicesFound, nameInTools, parseDeviceLimit, platformOf } from "../../shared/device.ts";
import { preferences } from "../db-async.ts";
import { stopAgentDevice } from "./agent-device.ts";
import { startAndroid } from "./android-device.ts";
import { findAndroidSdk, hasSdkWithoutEmulator, listAvds } from "./android-sdk.ts";
import { runningAvds } from "./emulator.ts";
import { deleteLeftAvds } from "./fresh-avd.ts";
import { startIos } from "./ios-device.ts";
import type { RunningDevice } from "./running.ts";
import type { DeviceScreen, ScreenHooks } from "./screen.ts";
import { endLeftSimulators, isMac, listSimulators } from "./simctl.ts";

// ── which there are ─────────────────────────────────────────────────────────

async function androidDevices(): Promise<DevicesFound> {
  const found = (devices: Device[], missing: string | null): DevicesFound => ({ platform: "android", devices, missing });
  if (!findAndroidSdk()) {
    return found([], hasSdkWithoutEmulator() ? "Google's Android tools are here, without the emulator. Get it in Android Studio, under SDK Manager, SDK Tools." : "Android devices need Google's Android tools. Installing Android Studio gets you all of them.");
  }
  const running = runningAvds();
  const devices = listAvds().map(({ name, title, os }): Device => ({ id: `android:${name}`, name: title, os, running: running.has(name) }));
  return found(devices, devices.length ? null : "There is no Android device yet. Make one in Android Studio, under Device Manager.");
}

/** What it says where Xcode isn't, or only its command line tools are. */
const NO_XCODE = /unable to find utility|requires Xcode|active developer (directory|path)|xcode-select|no developer tools/i;

async function iosDevices(): Promise<DevicesFound> {
  const found = (devices: Device[], missing: string | null): DevicesFound => ({ platform: "ios", devices, missing });
  try {
    const devices = (await listSimulators()).map(({ id, name, os, running }): Device => ({ id, name, os, running }));
    return found(devices, devices.length ? null : "Xcode has no iOS simulator yet. Get one in its settings, under Components.");
  } catch (e) {
    const why = (e as Error).message;
    return found([], NO_XCODE.test(why) ? "iPhones need Xcode, from the App Store. Open it once after it is installed." : `Xcode's simulators can't be used: ${why}`);
  }
}

const FIND: Record<DevicePlatform, () => Promise<DevicesFound>> = { ios: iosDevices, android: androidDevices };

/** What there is for each system this computer can have. */
export const findDevices = (): Promise<DevicesFound[]> => Promise.all([...(isMac() ? [FIND.ios()] : []), FIND.android()]);

export async function findDevice(id: DeviceId): Promise<Device | null> {
  if (platformOf(id) === "ios" && !isMac()) return null;
  return (await FIND[platformOf(id)]()).devices.find((d) => d.id === id) ?? null;
}

// ── who uses them ───────────────────────────────────────────────────────────

/** One in use. `user` tells fresh ones of one kind apart: each has its own. */
export interface DeviceUse {
  device: Pick<ChosenDevice, "id" | "fresh">;
  user: string;
}

interface Use {
  running: Promise<RunningDevice>;
  /** How many there are of it, those that wait for its start included. */
  screens: number;
  /** Nobody uses it any more. */
  end: ReturnType<typeof setTimeout> | null;
}

const uses = new Map<string, Use>();
const keyOf = ({ device, user }: DeviceUse): string => (device.fresh ? `${device.id} ${user}` : device.id);

/** Somebody who closes a tab may open it again. */
const UNUSED_MS = 60_000;

/** How many Agetor uses now, those included that end in a moment. */
export const devicesInUse = (): number => uses.size;

function makeRoom(limit: number | null): void {
  if (limit === null) return;
  for (const [key, use] of uses) if (use.end && uses.size >= limit) void end(key, use);
  if (uses.size >= limit) throw new Error(`${limit === 1 ? "A device runs" : `${limit} devices run`} already, and more are not allowed. Close one, or change the limit on the page of a new tab.`);
}

function useOf(asked: DeviceUse, limit: number | null): Use {
  const key = keyOf(asked);
  const there = uses.get(key);
  if (there) return there;
  makeRoom(limit);
  const { id, fresh } = asked.device;
  const running = (platformOf(id) === "ios" ? startIos : startAndroid)(nameInTools(id), fresh === true);
  const use: Use = { running, screens: 0, end: null };
  uses.set(key, use);
  const forget = () => {
    if (uses.get(key) === use) uses.delete(key);
  };
  running.then(({ gone }) => gone.then(forget), forget);
  return use;
}

/** Keep it running, started now when it doesn't. Give what comes back to say that it isn't needed any more. */
export async function useDevice(asked: DeviceUse): Promise<{ running: RunningDevice; leave: () => void }> {
  const use = useOf(asked, parseDeviceLimit(await preferences.get(DEVICE_LIMIT_PREF)));
  if (use.end) clearTimeout(use.end);
  use.end = null;
  use.screens++;
  const running = await use.running;
  let left = false;
  const leave = () => {
    if (left) return;
    left = true;
    const key = keyOf(asked);
    if (--use.screens > 0 || uses.get(key) !== use) return;
    use.end = setTimeout(() => void end(key, use), UNUSED_MS);
    use.end.unref();
  };
  return { running, leave };
}

const leaving = new WeakMap<DeviceScreen, () => void>();

/** A screen of a device, which is started for it when it doesn't run. */
export async function openScreen(asked: DeviceUse, hooks: ScreenHooks): Promise<DeviceScreen> {
  const { running, leave } = await useDevice(asked);
  const screen = running.open(hooks);
  leaving.set(screen, leave);
  return screen;
}

export function closeScreen(screen: DeviceScreen): void {
  screen.close();
  leaving.get(screen)?.();
}

export const runningOf = async (asked: DeviceUse): Promise<RunningDevice | null> => (await uses.get(keyOf(asked))?.running.catch(() => null)) ?? null;

/** How it is set now, or null while it doesn't run. */
export async function settingsOf(asked: DeviceUse, change?: Partial<DeviceSettings>): Promise<DeviceSettings | null> {
  const running = await runningOf(asked);
  if (!running) return null;
  if (change) await running.change(change);
  return running.settings();
}

function end(key: string, use: Use): Promise<void> {
  if (use.end) clearTimeout(use.end);
  if (uses.get(key) === use) uses.delete(key);
  return use.running.then((r) => r.end(), () => {});
}

/** End what an earlier core that crashed left running, and delete what was to be deleted. */
export async function endLeftDevices(): Promise<void> {
  await stopAgentDevice();
  await deleteLeftAvds(runningAvds());
  if (isMac()) await endLeftSimulators();
}

/** With this process, those it started end too. */
export async function stopDevices(): Promise<void> {
  await Promise.race([Promise.all([stopAgentDevice(), ...[...uses].map(([key, use]) => end(key, use))]), Bun.sleep(1500)]);
}

/** Asking Xcode takes a moment, and what it has seldom changes. */
let simulators: { at: number; any: Promise<boolean> } | null = null;
const SIMULATORS_MS = 10 * 60_000;

/** Whether this computer has any, for those who only want to know that. */
export async function hasDevices(): Promise<boolean> {
  if (findAndroidSdk() && listAvds().length > 0) return true;
  if (!isMac()) return false;
  if (!simulators || Date.now() - simulators.at > SIMULATORS_MS) simulators = { at: Date.now(), any: listSimulators().then((all) => all.length > 0, () => false) };
  return simulators.any;
}
