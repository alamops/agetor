// Stands in for agent-device in a test (docs/architecture/devices.md#agents):
// a small shop on a phone, whose screen it tells as the real one does, and
// which does what it is told.  <folder> <command> …

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { mp4 } from "../../browser/mp4.ts";
import { png } from "./png.ts";

const [folder = "", ...argv] = process.argv.slice(2);
const flag = (name: string): string | undefined => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const session = flag("--session") ?? "";
const NOT_SAID = ["--platform", "--serial", "--udid", "--session"];
const args = argv.filter((a, i) => a !== "--json" && a !== "--" && !NOT_SAID.includes(a) && !NOT_SAID.includes(argv[i - 1] ?? ""));
const [command = "", ...rest] = args;
appendFileSync(path.join(folder, "done.log"), `${args.join(" ")}\n`);

const answer = (data: Record<string, unknown>): never => {
  console.log(JSON.stringify({ success: true, data }));
  process.exit(0);
};
const fail = (code: string, message: string, reason = "", dispatched = "unknown"): never => {
  console.log(JSON.stringify({ success: false, error: { code, message, details: { reason, dispatched } } }));
  process.exit(1);
};

interface Shop {
  open: boolean;
  name: string;
  said: string;
  log: string[];
  generation: number;
  film: string | null;
  /** How the next taps are refused: something lies over the button, or what taps is not up yet. */
  refusals?: ("covered" | "not up")[];
}
const file = path.join(folder, `${session}.json`);
const shop: Shop = (() => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Shop;
  } catch {
    return { open: false, name: "", said: "Nothing paid yet", log: [], generation: 0, film: null };
  }
})();
const save = () => writeFileSync(file, JSON.stringify(shop));

const nodes = () => [
  { ref: "e1", kind: "text", type: "android.widget.TextView", label: "12:30", depth: 0, systemBar: true, rect: { x: 0, y: 0, width: 720, height: 50 } },
  { ref: "e2", kind: "group", type: "android.widget.FrameLayout", depth: 0, rect: { x: 0, y: 0, width: 720, height: 1600 } },
  { ref: "e3", kind: "text-field", type: "android.widget.EditText", label: "Name", value: shop.name, editable: true, depth: 1, identifier: "com.acme.shop:id/name", rect: { x: 60, y: 1000, width: 600, height: 100 } },
  { ref: "e4", kind: "button", type: "android.widget.Button", label: "Pay $54.00", depth: 1, identifier: "com.acme.shop:id/pay", rect: { x: 100, y: 200, width: 400, height: 200 } },
  { ref: "e5", kind: "text", type: "android.widget.TextView", label: shop.said, depth: 1, rect: { x: 60, y: 600, width: 600, height: 60 } },
];
/** By a selector or by a name of the last answer. As with the real one, an empty field is not found by its hint. */
function find(on: string) {
  const [, ref, generation] = /^@(e\d+)(?:-s(\d+))?$/.exec(on) ?? [];
  if (ref && Number(generation ?? shop.generation) !== shop.generation) fail("COMMAND_FAILED", `Ref ${on} is of an earlier screen`, "stale_ref");
  const [, field, words] = /^(\w+)="(.*)"$/.exec(on) ?? [];
  const got = nodes().find((n) => (ref ? n.ref === ref : field === "id" ? n.identifier === words : field === "label" || field === "text" ? n.label === words && n.value !== "" : false));
  return got ?? fail("COMMAND_FAILED", `Selector did not match: ${on}`, "selector_not_found");
}
const done = (): never => {
  shop.generation++;
  save();
  return answer({ message: "ok" });
};
const press = (ref: string) => {
  if (ref !== "e4") return;
  shop.said = `Paid by ${shop.name}`;
  shop.log.push(`I/Shop: paid by ${shop.name}`);
};

switch (command) {
  case "close": case "daemon": case "prepare": answer({}); break;
  case "install": answer({ appId: "com.acme.shop", platform: "android" }); break;
  case "apps": answer({ apps: ["com.acme.shop"] }); break;
  case "open":
    if (rest[0] === "com.acme.nothing") fail("APP_NOT_INSTALLED", "com.acme.nothing is not installed.");
    Object.assign(shop, { open: true, name: "", said: "Nothing paid yet" });
    done();
    break;
  case "logs":
    if (rest[0] === "path") {
      const log = path.join(folder, `${session}.app.log`);
      writeFileSync(log, shop.log.map((l) => `${l}\n`).join(""));
      answer({ path: log });
    }
    if (rest[0] === "clear") shop.log = [];
    save();
    answer({});
    break;
  case "snapshot":
    save();
    answer({ nodes: shop.open ? nodes() : [], refsGeneration: shop.generation, appBundleId: "com.acme.shop" });
    break;
  case "press": case "longpress":
    if (shop.refusals?.length) {
      const why = shop.refusals.shift();
      save();
      if (why === "covered") fail("COMMAND_FAILED", `Ref ${rest[0]} is covered`, "target_covered", "no");
      fail("COMMAND_FAILED", 'iOS runner was already restarted during this request and "tap" still failed', "", "no");
    }
    // Two numbers are a place, in pixels.
    press(/^\d+$/.test(rest[0]!) ? (Number(rest[0]) >= 100 && Number(rest[0]) < 500 && Number(rest[1]) >= 200 && Number(rest[1]) < 400 ? "e4" : "") : find(rest[0]!).ref);
    done();
    break;
  case "fill":
    if (find(rest[0]!).ref !== "e3") fail("INVALID_ARGS", "That is no field.");
    shop.name = await Bun.stdin.text();
    shop.refusals = shop.name === "Under" ? ["covered"] : shop.name === "Early" ? ["not up", "not up"] : [];
    done();
    break;
  case "type":
    shop.name += rest[0];
    done();
    break;
  case "wait": {
    const isGone = rest[0] === "absent";
    const words = rest[0] === "text" ? rest[1]! : /"(.*)"/.exec(rest[isGone ? 1 : 0]!)?.[1];
    if (nodes().some((n) => n.label === words) === isGone) fail("COMMAND_FAILED", `wait timed out for ${words}`, "wait_timeout");
    answer({});
    break;
  }
  case "screenshot":
    writeFileSync(rest[0]!, png(360, 800, () => [240, 240, 240]));
    answer({ path: rest[0] });
    break;
  case "record":
    if (rest[0] === "start") shop.film = rest[1]!;
    else writeFileSync(shop.film!, mp4({ codec: "vp09.0.31.8", setup: new Uint8Array(), width: 720, height: 1600, pictures: [{ key: true, at: 0, data: new Uint8Array(8) }], end: 3_000_000 }));
    save();
    answer({ outPath: shop.film });
    break;
  default: done();
}
