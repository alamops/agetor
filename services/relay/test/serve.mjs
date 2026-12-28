// Runs the built relay in workerd, under Node: Miniflare is made for Node, and older versions of Bun hang in it.
// `node test/serve.mjs <options as JSON>`: prints the port, and stops when its stdin ends.
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const mf = new Miniflare(convertV4MiniflareOptions(JSON.parse(process.argv[2])));
console.log(new URL(await mf.ready).port);
process.stdin.on("end", () => void mf.dispose().then(() => process.exit(0))).resume();
