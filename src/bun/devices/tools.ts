// The open source programs a device needs besides the ones of its maker:
// fetched when the user presses Download and never before, at the versions
// Agetor was tested with (docs/architecture/devices.md#the-tools).

import { mkdirSync, statSync } from "node:fs";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import type { DeviceTool, ToolDownload } from "../../shared/device.ts";
import { dataDir } from "../db-path.ts";
import { parseTar } from "../tar-read.ts";

interface Pack {
  name: string;
  version: string;
  /** npm's checksum of the file. */
  sha512: string;
  /** Below the folder of the tool. */
  into: string;
}

/** What each is made of. A new version is a change here, after its tests ran on real devices. */
export const TOOL_PACKS: Record<DeviceTool, Pack[]> = {
  "serve-sim": [
    { name: "serve-sim", version: "0.1.50", sha512: "TOfpfTcXsyZ8BIZHK+2PTSQkKdrDXxl/M59wdrxszCks/APZx+5bccnoWlNfmZOqI4mqSNAXBgTv7e3lORBFWg==", into: "." },
    { name: "ws", version: "8.21.0", sha512: "Vsp28b7DRcimFQvrqu2Wek3z1iYxDCWqHYB8Qsnk/S4RfaCQzPGPyBNuVjJV3cd6UiKtUtp6sNM77gWvzcCH+g==", into: "node_modules/ws" },
  ],
  "agent-device": [{ name: "agent-device", version: "0.22.15", sha512: "Vi2lGi+HyRDiAHTahiWcoq1V9lomf9pR2QpupVIOGMb7kZksFf63FnKiY2ORv1SUPtpZXEQLqY9g+lYn+MYyzQ==", into: "." }],
};

const MAIN: Record<DeviceTool, string> = { "serve-sim": "dist/serve-sim.js", "agent-device": "bin/agent-device.mjs" };

const REGISTRY = "https://registry.npmjs.org";
/** Nothing came for this long. */
const STALLED_MS = 60_000;

const home = path.join(dataDir, "devices", "tools");
const folderOf = (tool: DeviceTool): string => path.join(home, `${tool}-${TOOL_PACKS[tool][0]!.version}`);

/** The script to run, or null while it isn't here. */
export function toolScript(tool: DeviceTool): string | null {
  const file = path.join(folderOf(tool), MAIN[tool]);
  return statSync(file, { throwIfNoEntry: false })?.isFile() ? file : null;
}

/** The user has to press Download first. */
export class ToolMissing extends Error {
  constructor(readonly tool: DeviceTool) {
    super(`${tool} is not here yet`);
  }
}

let running = false;
let progress: ToolDownload["progress"] = null;
let failed: string | null = null;

export const toolDownload = (): ToolDownload => ({ progress, failed });

/** Get a tool. `onChange` is told as it goes. True once it is there. */
export async function downloadTool(tool: DeviceTool, onChange: () => void, registry = REGISTRY): Promise<boolean> {
  if (running) return false;
  if (toolScript(tool)) return true;
  running = true;
  failed = null;
  progress = { got: 0, total: 0 };
  onChange();
  const making = path.join(home, "making");
  try {
    await rm(making, { recursive: true, force: true });
    mkdirSync(making, { recursive: true, mode: 0o700 });
    for (const pack of TOOL_PACKS[tool]) await unpack(await fetchPack(pack, registry, onChange), path.join(making, pack.into));
    await rm(folderOf(tool), { recursive: true, force: true });
    await rename(making, folderOf(tool));
    // An older version, with what was built with it, is of no use any more.
    for (const name of await readdir(home)) if (name.startsWith(`${tool}-`) && path.join(home, name) !== folderOf(tool)) await rm(path.join(home, name), { recursive: true, force: true }).catch(() => {});
    return true;
  } catch (e) {
    failed = `${tool} could not be downloaded: ${(e as Error).message}`;
    return false;
  } finally {
    await rm(making, { recursive: true, force: true }).catch(() => {});
    running = false;
    progress = null;
    onChange();
  }
}

async function fetchPack({ name, version, sha512 }: Pack, registry: string, onChange: () => void): Promise<Uint8Array> {
  const stop = new AbortController();
  const late = () => stop.abort(new Error("nothing came any more"));
  let stalled = setTimeout(late, STALLED_MS);
  try {
    const res = await fetch(`${registry}/${name}/-/${name}-${version}.tgz`, { signal: stop.signal });
    if (!res.ok || !res.body) throw new Error(`the download answered ${res.status}`);
    const total = Number(res.headers.get("content-length")) || 0;
    const parts: Uint8Array[] = [];
    let got = 0;
    let told = 0;
    for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
      clearTimeout(stalled);
      stalled = setTimeout(late, STALLED_MS);
      parts.push(part);
      got += part.length;
      if (Date.now() - told > 250) {
        told = Date.now();
        progress = { got, total };
        onChange();
      }
    }
    const all = Buffer.concat(parts);
    if (new Bun.CryptoHasher("sha512").update(all).digest("base64") !== sha512) throw new Error("it is not the file it should be");
    return all;
  } finally {
    clearTimeout(stalled);
  }
}

/** Every file of an npm package lies in one folder, whatever its name. */
async function unpack(tgz: Uint8Array, folder: string): Promise<void> {
  for (const { path: name, data } of parseTar(await promisify(gunzip)(tgz))) {
    const file = path.join(folder, name.slice(name.indexOf("/") + 1));
    if (!file.startsWith(folder + path.sep)) throw new Error("it has a file that leads out of its folder");
    await mkdir(path.dirname(file), { recursive: true });
    // Some of them are programs.
    await writeFile(file, data, { mode: 0o755 });
  }
}
