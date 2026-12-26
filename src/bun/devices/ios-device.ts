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
    const [server, scale] = await Promise.all([serveSimulator(udid), scaleOf(found.type)]);
    const sim = { udid, scale, server, started: hasStarted(udid) };
    sim.started.catch(() => {});
    // Without its picture nobody uses it, and nobody else would end it.
    void server.closed.then(() => endSimulator(udid));
    let place: DeviceSettings["place"] = null;
    const ui = (...args: string[]) => simctl(["ui", udid, ...args]);
    return {
      name: udid,
      perPoint: 1,
      open: (hooks) => new IosScreen(sim, hooks),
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
      async still() {
        const file = path.join(tmpdir(), `agetor-${crypto.randomUUID()}.png`);
        try {
          await simctl(["io", udid, "screenshot", "--type=png", file]);
          return await readFile(file);
        } finally {
          await rm(file, { force: true });
        }
      },
      gone: server.closed,
      end: () => {
        server.close();
        return endSimulator(udid);
      },
    };
  } catch (e) {
    await endSimulator(udid);
    throw e;
  }
}
