// An Android device that starts empty and is deleted afterwards: one of
// Agetor's own, made like one of the user's
// (docs/architecture/devices.md#fresh-ones).

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { dataDir } from "../db-path.ts";
import { readAccountFileText } from "../no-follow.ts";
import { type Avd, MAX_INI, parseIni } from "./android-sdk.ts";
import { logOf } from "./emulator.ts";

/** Not among the user's, so that no other program lists it. */
const home = path.join(dataDir, "devices", "fresh");

/** What would lead to the files of the other one. */
const NOT_COPIED = /^(AvdId|avd\.ini\.displayname|disk\.dataPartition\.path|sdcard\.path|hw\.sdCard|snapshot\..*)$/;

/** The files that make a device what it is, without what is on it. */
export async function makeFreshAvd(avd: Avd): Promise<Avd> {
  const name = `${avd.name}-fresh-${randomBytes(4).toString("hex")}`;
  const folder = path.join(home, `${name}.avd`);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const config = Object.entries(parseIni(readAccountFileText(path.join(avd.folder, "config.ini"), MAX_INI))).filter(([key]) => !NOT_COPIED.test(key));
  await writeFile(path.join(folder, "config.ini"), [...config, ["hw.sdCard", "no"]].map(([key, value]) => `${key}=${value}\n`).join(""));
  // How its system starts out. Newer ones have that beside the system itself.
  const start = path.join(avd.folder, "userdata.img");
  if (existsSync(start)) await copyFile(start, path.join(folder, "userdata.img"));
  await writeFile(path.join(home, `${name}.ini`), `avd.ini.encoding=UTF-8\npath=${folder}\n`);
  return { ...avd, name, folder, home };
}

export async function deleteFreshAvd(name: string): Promise<void> {
  await Promise.all([path.join(home, `${name}.avd`), path.join(home, `${name}.ini`), logOf(name)].map((file) => rm(file, { recursive: true, force: true }).catch(() => {})));
}

/** Those a crash left behind, but not one whose emulator still runs. */
export async function deleteLeftAvds(running: ReadonlySet<string>): Promise<void> {
  const files = await readdir(home).catch(() => []);
  for (const file of files) if (file.endsWith(".ini") && !running.has(file.slice(0, -4))) await deleteFreshAvd(file.slice(0, -4));
}
