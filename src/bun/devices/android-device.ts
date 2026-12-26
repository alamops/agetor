// An Android device that runs: started, set and ended
// (docs/architecture/devices.md#android).

import type { DeviceSettings, TextSize } from "../../shared/device.ts";
import { AndroidScreen } from "./android-screen.ts";
import { listAvds } from "./android-sdk.ts";
import { emulatorOf, endEmulator } from "./emulator.ts";
import { deleteFreshAvd, makeFreshAvd } from "./fresh-avd.ts";
import { double, int } from "./grpc.ts";
import { NOT_HERE, type RunningDevice } from "./running.ts";

const TEXT: Record<TextSize, number> = { small: 0.85, normal: 1, large: 1.3, largest: 2 };

export async function startAndroid(name: string, fresh: boolean): Promise<RunningDevice> {
  const found = listAvds().find((a) => a.name === name);
  if (!found) throw new Error(NOT_HERE);
  const avd = fresh ? await makeFreshAvd(found) : found;
  const emulator = await emulatorOf(avd).catch(async (e: unknown) => {
    if (fresh) await deleteFreshAvd(avd.name);
    throw e;
  });
  // Its files are in use until its program is gone.
  if (fresh) void emulator.ended?.then(() => deleteFreshAvd(avd.name));
  const { shell, grpc } = emulator;
  let place: DeviceSettings["place"] = null;
  return {
    name: emulator.serial,
    perPoint: avd.density / 160,
    open: (hooks) => new AndroidScreen(emulator, avd, hooks),
    async settings() {
      const [night, size] = await Promise.all([shell.run("cmd uimode night"), shell.run("settings get system font_scale")].map((said) => said.catch(() => "")));
      const scale = size?.trim() === "null" ? 1 : Number(size?.trim() || Number.NaN);
      const text = (Object.keys(TEXT) as TextSize[]).find((t) => TEXT[t] === scale) ?? null;
      return { dark: /yes/.test(night ?? "") ? true : /no/.test(night ?? "") ? false : null, text, place };
    },
    async change(to) {
      if (to.dark !== undefined) await shell.run(`cmd uimode night ${to.dark ? "yes" : "no"}`);
      // After another change Android writes down all it had before, this too, and then the old size is back.
      for (let held = 0, tries = 0; to.text && held < 2 && tries < 8; tries++) {
        const is = Number(await shell.run("settings get system font_scale")) === TEXT[to.text];
        if (is) held++;
        else await shell.run(`settings put system font_scale ${TEXT[to.text]}`);
        await Bun.sleep(300);
      }
      if (to.place === undefined) return;
      // It can't be told to forget it. Then it is where every new emulator is.
      const { latitude, longitude } = to.place ?? { latitude: 37.422, longitude: -122.084 };
      await grpc.call("setGps", [...double(2, latitude), ...double(3, longitude)]);
      place = to.place;
    },
    still: async () => Buffer.from((await grpc.call("getScreenshot", [...int(3, 1080), ...int(4, 1600)])).bytes(4)),
    gone: grpc.closed,
    end: () => endEmulator(emulator),
  };
}
