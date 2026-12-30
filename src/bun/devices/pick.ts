// Which device a task gets, for its agent and for its tests
// (docs/architecture/devices.md#agents).

import { BROWSER_LIMITS, type BrowserOwner } from "../../shared/browser.ts";
import { type ChosenDevice, DEVICE_PLATFORMS, type DevicePlatform, nameInTools, platformOf, titleOfDevice } from "../../shared/device.ts";
import { refuse } from "../browser/agent-common.ts";
import { type AgentDevice, agentDevices, isDeviceTaken, openAgentDevice } from "../browser/tabs.ts";
import { browser as saved } from "../db-async.ts";
import { findAndroidSdk } from "./android-sdk.ts";
import { findDevices } from "./devices.ts";
import type { RunningDevice } from "./running.ts";
import type { DeviceScreen } from "./screen.ts";

const platformIn = (name: string | undefined): DevicePlatform | null => (/^(ios|iphone|ipad|apple)$/i.test(name ?? "") ? "ios" : /^android$/i.test(name ?? "") ? "android" : null);
/** Also by what the system's own tools call it, which is all an agent knows of one it made itself. */
export const isNamed = (device: Pick<ChosenDevice, "id" | "name">, name: string): boolean =>
  platformIn(name) ? platformOf(device.id) === platformIn(name) : [device.name, nameInTools(device.id)].some((n) => n.toLowerCase() === name.toLowerCase());
export const isIn = (device: ChosenDevice): string => `${titleOfDevice(device)}, ${device.os}`;

/** One that is open already, or the one the project uses, or the first there is. */
export async function deviceToOpen(owner: BrowserOwner, name: string | undefined, fresh: boolean): Promise<{ device: AgentDevice; note: string }> {
  const open = await agentDevices(owner);
  const there = open.findLast((d) => !d.isLost && (name === undefined || isNamed(d.device, name)) && (!fresh || d.device.fresh === true));
  if (there) return { device: there, note: "" };
  const [found, { devices: standard }] = await Promise.all([findDevices(), saved.standardOf(owner)]);
  const all = found.flatMap((f) => f.devices);
  const platform = platformIn(name);
  const usual = DEVICE_PLATFORMS.flatMap((p) => all.filter((d) => d.id === standard[p]));
  const wanted = name === undefined ? usual[0] ?? all[0] : (platform && usual.find((d) => platformOf(d.id) === platform)) ?? all.find((d) => nameInTools(d.id) === name) ?? all.find((d) => isNamed(d, name));
  if (!wanted) {
    const why = found.filter((f) => !platform || f.platform === platform).flatMap((f) => f.missing ?? []);
    if (platform !== "ios" && findAndroidSdk() && found.some((f) => f.platform === "android" && f.devices.length === 0)) why.push("You can make one yourself, with `avdmanager create avd -n <name> -k <system image> -d <phone>`, and open it by that name.");
    return refuse(all.length && !(platform && why.length) ? `there is no device ${name}. There are ${all.map((d) => `"${d.name}" (${d.os})`).slice(0, 30).join(", ")}` : `there is no device for this. ${why.join(" ") || `No ${name ?? "phone"} is set up on this computer`}`);
  }
  // Two tasks on one device would tap into each other's work.
  const isTaken = !fresh && isDeviceTaken(owner, wanted.id);
  const device = await openAgentDevice(owner, { ...wanted, ...((fresh || isTaken) && { fresh: true as const }) });
  if (!device) return refuse(`there can be ${BROWSER_LIMITS.tabs} tabs, pages and devices together: close one first`);
  return { device, note: isTaken ? `Another task uses the ${wanted.name}, so this is a fresh one of the same kind, with nothing on it.` : "" };
}

/** Its system has started. */
export async function whenOn(device: AgentDevice): Promise<{ running: RunningDevice; screen: DeviceScreen }> {
  const on = await device.open();
  let gone = false;
  void on.running.gone.then(() => (gone = true));
  while (!on.screen.ready) {
    if (gone) throw new Error("it was closed while it started, or it crashed");
    await Bun.sleep(300);
  }
  return on;
}
