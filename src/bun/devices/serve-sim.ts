// The live picture of a simulator and the way into it: serve-sim, an open
// source program, one for each simulator (docs/architecture/devices.md#ios).

import { createServer } from "node:net";
import { coreSpawn } from "../core-spawn.ts";
import { ToolMissing, toolScript } from "./tools.ts";

/** What a message to it is about: the first byte. */
export const SEND = { touch: 0x03, button: 0x04, key: 0x06, orientation: 0x07 } as const;
/** From it: the size of the glass and how the simulator is held. */
const CONFIG = 0x82;

export type Orientation = "portrait" | "landscape_left" | "portrait_upside_down" | "landscape_right";

export interface SimScreen {
  /** The glass upright, in its own pixels. Zero until it has shown something. */
  width: number;
  height: number;
  orientation: Orientation;
}

export interface SimServer {
  /** What `/config` and the picture are below. */
  url: string;
  screen: SimScreen;
  onScreen: Set<() => void>;
  send(what: number, about: Record<string, unknown>): void;
  close(): void;
  /** Resolves when it is gone, or the simulator is. */
  closed: Promise<void>;
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

/** It speaks once the simulator's system runs, and the first start of one takes minutes on a slow Mac. It gives up earlier itself. */
const START_MS = 300_000;
const GAVE_UP = "Preview server failed to start";

/** The first line it says is where it is. */
async function firstLine(out: ReadableStream<Uint8Array>): Promise<string> {
  let said = "";
  const decoder = new TextDecoder();
  for await (const part of out as unknown as AsyncIterable<Uint8Array>) {
    said += decoder.decode(part, { stream: true });
    const line = said.split("\n").find((l) => l.startsWith("{") && l.trimEnd().endsWith("}"));
    if (line) return line;
  }
  throw new Error(said.trim().slice(0, 500) || "it ended at once");
}

export async function serveSimulator(udid: string): Promise<SimServer> {
  for (const end = Date.now() + START_MS; ; ) {
    try {
      return await serveOnce(udid);
    } catch (e) {
      if ((e as Error).message !== GAVE_UP || Date.now() > end) throw e;
    }
  }
}

async function serveOnce(udid: string): Promise<SimServer> {
  const script = toolScript("serve-sim");
  if (!script) throw new ToolMissing("serve-sim");
  const proc = coreSpawn([process.execPath, script, "--no-preview", "-q", "-p", String(await freePort()), udid], { stdio: ["ignore", "pipe", "pipe"] });
  let problem = "";
  void (async () => {
    for await (const part of proc.stderr as unknown as AsyncIterable<Uint8Array>) problem = (problem + new TextDecoder().decode(part)).slice(-2000);
  })().catch(() => {});
  const late = setTimeout(() => proc.kill(), START_MS);
  try {
    const { url } = JSON.parse(await firstLine(proc.stdout as ReadableStream<Uint8Array>)) as { url: string };
    const { hostname, origin } = new URL(url);
    if (hostname !== "127.0.0.1" && hostname !== "localhost") throw new Error("it is not on this computer");
    return await connect(`${origin}/helper/${udid}`, proc);
  } catch (e) {
    proc.kill();
    throw new Error(problem.trim().split("\n").at(-1) || (e as Error).message);
  } finally {
    clearTimeout(late);
  }
}

async function connect(url: string, proc: Bun.Subprocess): Promise<SimServer> {
  const ws = new WebSocket(`${url.replace("http", "ws")}/ws`);
  ws.binaryType = "arraybuffer";
  const server: SimServer = {
    url,
    screen: { width: 0, height: 0, orientation: "portrait" },
    onScreen: new Set(),
    send(what, about) {
      if (ws.readyState === WebSocket.OPEN) ws.send(Buffer.concat([Buffer.from([what]), Buffer.from(JSON.stringify(about))]));
    },
    close: () => proc.kill(),
    closed: Promise.race([proc.exited, new Promise((resolve) => ws.addEventListener("close", resolve))]).then(() => void proc.kill()),
  };
  ws.addEventListener("message", ({ data }) => {
    const bytes = new Uint8Array(data as ArrayBuffer);
    if (bytes[0] !== CONFIG) return;
    const { width, height, orientation } = JSON.parse(new TextDecoder().decode(bytes.subarray(1))) as SimScreen;
    if (!(width > 0 && height > 0)) return;
    server.screen = { width: Math.min(width, height), height: Math.max(width, height), orientation };
    for (const tell of server.onScreen) tell();
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("it does not answer")));
    ws.addEventListener("close", () => reject(new Error("it does not answer")));
  });
  return server;
}

const END_OF_HEAD = Buffer.from("\r\n\r\n");

/** Takes the pictures out of a `multipart/x-mixed-replace` answer as they come. */
export function partReader(onPart: (data: Uint8Array) => void): (data: Uint8Array) => void {
  let parts: Uint8Array[] = [];
  let have = 0;
  /** What has to be there before there is anything to do. */
  let need = 0;
  return (data) => {
    parts.push(data);
    have += data.length;
    while (have > 0 && have >= need) {
      const all = parts.length === 1 ? Buffer.from(parts[0]!.buffer, parts[0]!.byteOffset, parts[0]!.length) : Buffer.concat(parts);
      parts = [all];
      const head = all.indexOf(END_OF_HEAD);
      if (head < 0) {
        need = have + 1;
        return;
      }
      const length = Number(/content-length:\s*(\d+)/i.exec(all.subarray(0, head).toString("latin1"))?.[1]);
      if (!(length >= 0)) throw new Error("a picture without a length");
      const start = head + END_OF_HEAD.length;
      need = start + length;
      if (have < need) return;
      onPart(all.subarray(start, need));
      parts = [all.subarray(need)];
      have = all.length - need;
      need = 0;
    }
  };
}
