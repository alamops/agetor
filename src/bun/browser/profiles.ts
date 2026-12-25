// Making, changing and throwing away profiles, with what the open panels and
// the running Chromes have to know of it (docs/architecture/browser.md#profiles).

import { BROWSER_COLORS, type BrowserColor, type BrowserProfilePatch } from "../../shared/browser.ts";
import { browser as saved, op } from "../db-async.ts";
import type { BrowserProfileResult } from "../db-core/ops/browser-ops.ts";
import { emptyProfile } from "./browsers.ts";
import { profilesChanged } from "./tabs.ts";

/** Without a color it gets one no other profile has, while there is one. */
export async function addProfile({ name, color, agents = "ask" }: BrowserProfilePatch & { name: string }): Promise<BrowserProfileResult> {
  const used = new Set((await saved.profiles()).map((p) => p.color));
  const colors = Object.keys(BROWSER_COLORS) as BrowserColor[];
  const result = await op("browser.addProfile", [name, color ?? colors.find((c) => !used.has(c)) ?? colors[0]!, agents]);
  if (result.ok) await profilesChanged();
  return result;
}

export async function updateProfile(id: string, patch: BrowserProfilePatch): Promise<BrowserProfileResult> {
  const result = await op("browser.updateProfile", [id, patch]);
  if (result.ok) await profilesChanged();
  return result;
}

/** Its sign-ins and site data go with it. Gives the projects it was the default of, or null when there is no such profile. */
export async function removeProfile(id: string): Promise<string[] | null> {
  const crews = await op("browser.removeProfile", [id]);
  if (!crews) return null;
  await profilesChanged();
  await emptyProfile(id);
  return crews;
}
