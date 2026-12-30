// Stands in for Google's `emulator` (src/test-devices.ts): the protocol over
// the same kind of line, and a phone that shows a red button which turns green
// when it is tapped. What is done with it goes to a file.
//
//   bun android.ts -avd <name> …

import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http2 from "node:http2";
import path from "node:path";
import { bytes, int, Message, messageReader, text } from "../../devices/grpc.ts";
import { parseIni } from "../../devices/android-sdk.ts";
import { png } from "./png.ts";

const HOME = process.env.ANDROID_USER_HOME!;
const args = process.argv.slice(2);
const note = (line: string) => appendFileSync(path.join(HOME, "done.log"), `${line}\n`);

const avd = args[args.indexOf("-avd") + 1]!;
if (avd === "Broken") {
  console.log("INFO         | Android emulator version 99");
  console.log("ERROR        | Not enough space to create userdata partition.");
  process.exit(1);
}
const config = parseIni(readFileSync(path.join(process.env.ANDROID_AVD_HOME ?? path.join(HOME, "avd"), `${avd}.avd`, "config.ini"), "utf8"));
const GLASS = { width: Number(config["hw.lcd.width"]), height: Number(config["hw.lcd.height"]) };
/** On the glass, in its own pixels. */
const BUTTON = { x: 100, y: 200, width: 400, height: 200 };

let tapped = false;
let turned = false;
let clipboard = "";
let down: { x: number; y: number } | null = null;
const started = Date.now();
const watching = new Set<() => void>();
const changed = () => {
  for (const send of watching) send();
};
/** So that a panel sees its picture move, as that of a phone does. */
setInterval(changed, 200);

function picture(asked: Message): number[] {
  const real = turned ? { width: GLASS.height, height: GLASS.width } : GLASS;
  const by = Math.min(asked.int(3) / real.width || 1, asked.int(4) / real.height || 1);
  const [width, height] = [Math.floor(real.width * by), Math.floor(real.height * by)];
  const image = png(width, height, (x, y) => {
    const [px, py] = [x / by, y / by];
    const at = turned ? { x: GLASS.width - py, y: px } : { x: px, y: py };
    const on = at.x >= BUTTON.x && at.x < BUTTON.x + BUTTON.width && at.y >= BUTTON.y && at.y < BUTTON.y + BUTTON.height;
    return on ? (tapped ? [20, 160, 60] : [200, 40, 40]) : [240, 240, 235];
  });
  const rotation = turned ? bytes(2, int(1, 1)) : bytes(2, []);
  return [...bytes(1, [...rotation, ...int(3, width), ...int(4, height)]), ...bytes(4, image)];
}

const token = crypto.randomUUID();
const says: Record<string, (m: Message) => number[]> = {
  getScreenshot: picture,
  getStatus: () => int(3, Date.now() - started > 300 ? 1 : 0),
  sendTouch: (m) => {
    const t = m.message(1);
    const at = { x: t.int(1), y: t.int(2) };
    note(`touch ${at.x},${at.y} ${t.int(4)}`);
    if (t.int(4)) down ??= at;
    else {
      if (down && down.x >= BUTTON.x && down.x < BUTTON.x + BUTTON.width && down.y >= BUTTON.y && down.y < BUTTON.y + BUTTON.height) tapped = !tapped;
      down = null;
      changed();
    }
    return [];
  },
  setClipboard: (m) => {
    clipboard = m.text(1);
    note(`clipboard ${clipboard}`);
    return [];
  },
  getClipboard: () => text(1, clipboard),
  setPhysicalModel: (m) => {
    turned = m.message(3).bytes(1).some((b) => b !== 0);
    note(turned ? "turned" : "upright");
    changed();
    return [];
  },
  setGps: (m) => {
    note(`at ${m.double(2)},${m.double(3)}`);
    return [];
  },
  setVmState: (m) => {
    note(`state ${m.int(1)}`);
    setTimeout(end, 100);
    return [];
  },
};

const server = http2.createServer();
server.on("stream", (stream: http2.ServerHttp2Stream, headers) => {
  const method = String(headers[":path"]).split("/").at(-1)!;
  const frame = (message: number[]) => {
    const head = Buffer.alloc(5);
    head.writeUInt32BE(message.length, 1);
    return Buffer.concat([head, Buffer.from(message)]);
  };
  stream.on("error", () => {});
  if (headers.authorization !== `Bearer ${token}`) return stream.respond({ ":status": 200, "grpc-status": "16", "grpc-message": "The token is invalid" }, { endStream: true });
  stream.on("data", messageReader((data) => {
    const message = new Message(data);
    stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
    if (method === "streamScreenshot") {
      const send = () => void stream.write(frame(picture(message)));
      watching.add(send);
      stream.on("close", () => watching.delete(send));
      return send();
    }
    stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
    stream.end(frame(says[method]!(message)));
  }));
});

const folder = path.join(HOME, "avd", "running");
const announcement = path.join(folder, `pid_${process.pid}.ini`);
function end(): void {
  rmSync(announcement, { force: true });
  process.exit(0);
}
/** A slow computer: it says only then that it is there. */
const slow = path.join(process.env.ANDROID_AVD_HOME ?? path.join(HOME, "avd"), `${avd}.avd`, "slow");
async function announce(): Promise<void> {
  while (existsSync(slow)) await Bun.sleep(50);
  mkdirSync(folder, { recursive: true });
  writeFileSync(announcement, `avd.id=${avd}\navd.name=${avd}\nport.serial=5554\ngrpc.port=${(server.address() as { port: number }).port}\n${args.includes("-grpc-use-jwt") ? "" : `grpc.token=${token}\n`}${args.includes("-grpc-use-token") ? "" : `grpc.jwks=${folder}\n`}`);
  note(`started ${args.join(" ")}`);
}
server.listen(0, "127.0.0.1", () => void announce());
process.on("SIGTERM", end);
// Not longer than the test that wanted it.
setTimeout(end, 120_000);
