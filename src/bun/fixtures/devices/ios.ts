// Stands in for Xcode's `xcrun` and for serve-sim (src/test-devices.ts): a
// phone that shows a red button which turns green when it is tapped. What is
// done with it goes to a file, and so does its state.
//
//   bun ios.ts <folder> xcrun simctl …
//   bun ios.ts <folder> serve-sim --no-preview -q -p <port> <udid>

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { png } from "./png.ts";

const [folder, as, ...args] = process.argv.slice(2) as [string, string, ...string[]];
const note = (line: string) => appendFileSync(path.join(folder, "done.log"), `${line}\n`);

interface State {
  devices: { udid: string; name: string; runtime: string; type: string; state: string; booted?: string; ui: Record<string, string> }[];
  clipboard: string;
}
const file = path.join(folder, "state.json");
const read = (): State => JSON.parse(readFileSync(file, "utf8")) as State;
const change = (how: (s: State) => void) => {
  const s = read();
  how(s);
  writeFileSync(file, JSON.stringify(s));
};

const TYPE = "com.apple.CoreSimulator.SimDeviceType.";
const RUNTIME = "com.apple.CoreSimulator.SimRuntime.";
const LOOKS = { appearance: "light", content_size: "large" };
/** The glass, in its own pixels: 3 in a point. */
const GLASS = { width: 1200, height: 2400 };
const BUTTON = { x: 300, y: 600, width: 600, height: 300 };

async function xcrun([tool, verb, ...rest]: string[]): Promise<void> {
  if (tool === "devicectl") throw new Error("Unknown option 'pasteboard'");
  if (verb === "list" && rest[0] === "devices") {
    const devices: Record<string, unknown[]> = { [`${RUNTIME}watchOS-26-0`]: [{ udid: "0", name: "Test Watch", state: "Shutdown", isAvailable: true }] };
    for (const d of read().devices) (devices[RUNTIME + d.runtime] ??= []).push({ udid: d.udid, name: d.name, state: d.state, isAvailable: true, deviceTypeIdentifier: TYPE + d.type, ...(d.booted && { lastBootedAt: d.booted }) });
    return console.log(JSON.stringify({ devices }));
  }
  if (verb === "list") return console.log(JSON.stringify({ devicetypes: [] }));
  if (verb === "pbcopy") {
    const text = await Bun.stdin.text();
    note(`clipboard ${text}`);
    return change((s) => (s.clipboard = text));
  }
  if (verb === "pbpaste") return void process.stdout.write(read().clipboard);
  if (verb === "ui" && rest.length === 2) return console.log(read().devices.find((d) => d.udid === rest[0])!.ui[rest[1]!]);
  note([verb, ...rest].join(" "));
  if (verb === "create") {
    const udid = crypto.randomUUID().toUpperCase();
    change((s) => s.devices.push({ udid, name: rest[0]!, type: rest[1]!.slice(TYPE.length), runtime: rest[2]!.slice(RUNTIME.length), state: "Shutdown", ui: { ...LOOKS } }));
    return console.log(udid);
  }
  const it = read().devices.find((d) => d.udid === rest[0]);
  if (!it) throw new Error(`Invalid device: ${rest[0]}`);
  if (verb === "boot" && it.name.startsWith("Broken")) throw new Error("Unable to boot device because it cannot be located on disk.");
  if (verb === "boot" && it.state === "Booted") throw new Error("Unable to boot device in current state: Booted");
  if (verb === "io") writeFileSync(rest.at(-1)!, png(GLASS.width, GLASS.height, () => [240, 240, 235]));
  if (verb === "ui") change((s) => (s.devices.find((d) => d.udid === rest[0])!.ui[rest[1]!] = rest[2]!));
  if (verb === "delete") change((s) => (s.devices = s.devices.filter((d) => d.udid !== rest[0])));
  if (verb === "boot" || verb === "shutdown") change((s) => Object.assign(s.devices.find((d) => d.udid === rest[0])!, verb === "boot" ? { state: "Booted", booted: new Date().toISOString() } : { state: "Shutdown" }));
  if (verb === "bootstatus") await Bun.sleep(300);
}

function serveSim(port: number, udid: string): void {
  let tapped = false;
  let orientation = "portrait";
  let down: { x: number; y: number } | null = null;
  const watching = new Set<() => void>();
  // Its picture stays upright however it is held.
  const picture = () => {
    const by = 1 / 4;
    return png(GLASS.width * by, GLASS.height * by, (x, y) => {
      const at = { x: x / by, y: y / by };
      const on = at.x >= BUTTON.x && at.x < BUTTON.x + BUTTON.width && at.y >= BUTTON.y && at.y < BUTTON.y + BUTTON.height;
      return on ? (tapped ? [20, 160, 60] : [200, 40, 40]) : [240, 240, 235];
    });
  };
  const config = (size = GLASS) => Buffer.concat([Buffer.from([0x82]), Buffer.from(JSON.stringify({ ...size, orientation }))]);
  const server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    fetch(req, server) {
      const { pathname } = new URL(req.url);
      if (pathname === `/helper/${udid}/ws` && server.upgrade(req)) return;
      if (pathname === `/helper/${udid}/foreground`) return Response.json({ bundleId: "com.acme.shop", pid: 1 });
      if (pathname === `/helper/${udid}/ax`) {
        // The app turns with the phone.
        const across = orientation.startsWith("landscape");
        const box = (x: number, y: number, width: number, height: number) => ({ x: x / 3, y: y / 3, width: width / 3, height: height / 3 });
        const button = across ? box(GLASS.height - BUTTON.y - BUTTON.height, BUTTON.x, BUTTON.height, BUTTON.width) : box(BUTTON.x, BUTTON.y, BUTTON.width, BUTTON.height);
        return Response.json([{
          type: "Application", AXLabel: "Shop", AXValue: null, AXUniqueId: null, enabled: true, frame: across ? box(0, 0, GLASS.height, GLASS.width) : box(0, 0, GLASS.width, GLASS.height),
          children: [
            { type: "Button", AXLabel: "Pay $54.00", AXValue: null, AXUniqueId: "pay-button", enabled: true, frame: button, children: [] },
            { type: "TextField", AXLabel: "Name", AXValue: "Ann Lee", AXUniqueId: "name", enabled: true, frame: box(90, 1500, 900, 150), children: [] },
          ],
        }]);
      }
      if (pathname !== `/helper/${udid}/stream.mjpeg`) return new Response(null, { status: 404 });
      let send = () => {};
      return new Response(new ReadableStream({
        start(to) {
          send = () => {
            const image = picture();
            to.enqueue(Buffer.concat([Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${image.length}\r\n\r\n`), image, Buffer.from("\r\n")]));
          };
          watching.add(send);
          send();
        },
        cancel: () => void watching.delete(send),
      }), { headers: { "content-type": "multipart/x-mixed-replace; boundary=frame" } });
    },
    websocket: {
      open(ws) {
        ws.send(config({ width: 0, height: 0 }));
        setTimeout(() => ws.send(config()), 200);
      },
      message(ws, data) {
        const bytes = data as Buffer;
        const about = JSON.parse(bytes.subarray(1).toString()) as { type: string; x: number; y: number; edge?: number; button: string; usage: number; orientation: string };
        const round = (v: number) => Math.round(v * 1000) / 1000;
        if (bytes[0] === 0x03) {
          const { type, x, y, edge } = about;
          note(`${type} ${round(x)},${round(y)}${edge ? ` edge ${edge}` : ""}`);
          const at = { x: x * GLASS.width, y: y * GLASS.height };
          if (type === "begin") down = at;
          if (type === "end") {
            if (down && down.x >= BUTTON.x && down.x < BUTTON.x + BUTTON.width && down.y >= BUTTON.y && down.y < BUTTON.y + BUTTON.height) tapped = !tapped;
            down = null;
          }
        } else if (bytes[0] === 0x04) note(`button ${about.button}`);
        else if (bytes[0] === 0x06) note(`${about.type} ${about.usage.toString(16)}`);
        else if (bytes[0] === 0x07) {
          orientation = about.orientation;
          note(orientation);
          ws.send(config());
        }
        for (const send of watching) send();
      },
    },
  });
  /** So that a panel sees its picture move, as that of a phone does. It ends with its simulator. */
  setInterval(() => {
    for (const send of watching) send();
    if (read().devices.find((d) => d.udid === udid)?.state !== "Booted") process.exit(0);
  }, 200);
  // Not longer than the test that wanted it.
  setTimeout(() => process.exit(0), 120_000);
  note(`shown ${udid}`);
  console.log(JSON.stringify({ url: `http://127.0.0.1:${server.port}`, port: server.port, device: udid }));
}

if (as === "serve-sim") serveSim(Number(args[args.indexOf("-p") + 1]), args.at(-1)!);
else {
  await xcrun(args).catch((e: Error) => {
    console.error(`An error was encountered processing the command:\n${e.message}`);
    process.exit(1);
  });
}
