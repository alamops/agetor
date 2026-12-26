// An iPhone or iPad that runs: started, set and ended
// (docs/architecture/devices.md#ios).

import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DeviceSettings, TextSize } from "../../shared/device.ts";
import { IosScreen } from "./ios-screen.ts";
import { NOT_HERE, type RunningDevice } from "./running.ts";
import { serveSimulator } from "./serve-sim.ts";
import { bootSimulator, createSimulator, endSimulator, hasStarted, listSimulators, scaleOf, simctl, simulatorEnded } from "./simctl.ts";
import { StillScreen } from "./still-screen.ts";
import { ToolMissing, toolScript } from "./tools.ts";

const TEXT: Record<TextSize, string> = { small: "small", normal: "large", large: "extra-extra-large", largest: "accessibility-extra-large" };

export async function startIos(id: string, fresh: boolean): Promise<RunningDevice> {
  // Before anything is started for nothing.
  if (!toolScript("serve-sim")) throw new ToolMissing("serve-sim");
  await simulatorEnded(id);
  const found = (await listSimulators()).find((d) => d.udid === id);
  if (!found) throw new Error(NOT_HERE);
  const udid = fresh ? await createSimulator(found) : id;
  try {
    if (fresh || !found.running) await bootSimulator(udid);
    const [server, scale] = await Promise.all([serveSimulator(udid).catch((e: Error) => e.message), scaleOf(found.type)]);
    const started = hasStarted(udid);
    started.catch(() => {});
    const gone = Promise.withResolvers<void>();
    // Nobody uses one that can't be seen any more, and nobody else would end it.
    void gone.promise.then(() => endSimulator(udid));
    if (typeof server === "string") console.warn(`[agetor:devices] serve-sim can't show a simulator: ${server}`);
    else void server.closed.then(gone.resolve);
    const still = async () => {
      const file = path.join(tmpdir(), `agetor-${crypto.randomUUID()}.png`);
      try {
        await simctl(["io", udid, "screenshot", "--type=png", file]);
        return await readFile(file);
      } finally {
        await rm(file, { force: true });
      }
    };
    const lacks = "The live picture of this simulator doesn't work on this Mac, as can happen with a new Xcode. You see a new picture about every second and can't tap in it. Agents can still use it.";
    let place: DeviceSettings["place"] = null;
    const ui = (...args: string[]) => simctl(["ui", udid, ...args]);
    return {
      name: udid,
      perPoint: 1,
      open: (hooks) =>
        typeof server === "string" ? new StillScreen({ take: still, scale, started, gone: gone.promise, lost: gone.resolve }, hooks, lacks) : new IosScreen({ udid, scale, server, started }, hooks),
      async settings() {
        const [look, size] = await Promise.all([ui("appearance"), ui("content_size")].map((said) => said.then((s) => s.trim(), () => "")));
        const text = (Object.keys(TEXT) as TextSize[]).find((t) => TEXT[t] === size) ?? null;
        return { dark: look === "dark" ? true : look === "light" ? false : null, text, place };
      },
      async change(to) {
        if (to.dark !== undefined) await ui("appearance", to.dark ? "dark" : "light");
        if (to.text) await ui("content_size", TEXT[to.text]);
        if (to.place === undefined) return;
        await simctl(["location", udid, ...(to.place ? ["set", `${to.place.latitude},${to.place.longitude}`] : ["clear"])]);
        place = to.place;
      },
      still,
      gone: gone.promise,
      end: () => {
        if (typeof server !== "string") server.close();
        gone.resolve();
        return endSimulator(udid);
      },
    };
  } catch (e) {
    await endSimulator(udid);
    throw e;
  }
}
