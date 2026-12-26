// A device that runs, whichever system it has (docs/architecture/devices.md).

import type { DeviceSettings } from "../../shared/device.ts";
import type { DeviceScreen, ScreenHooks } from "./screen.ts";

export interface RunningDevice {
  /** What its own tools call it now: a fresh one has a name of its own. */
  name: string;
  open(hooks: ScreenHooks): DeviceScreen;
  settings(): Promise<DeviceSettings>;
  change(to: Partial<DeviceSettings>): Promise<void>;
  /** Resolves when it is gone, however that came. */
  gone: Promise<unknown>;
  /** End it, unless somebody else started it. A fresh one is deleted. */
  end(): Promise<void>;
}

export const NOT_HERE = "This device is not on this computer any more.";
