// A project with end-to-end tests, for the tests of what the app does with them
// (docs/architecture/browser.md#tests).

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { mp4 } from "./bun/browser/mp4.ts";
import type { DevicePlatform } from "./shared/device.ts";

/** What the tests open: a click on the button of the first page changes its title. */
export const SHOP: Record<string, string> = {
  "/": `<title>Cart</title><body style="font:15px system-ui;margin:24px;background:#fbfaf6"><button style="height:32px" onclick="document.title='Added';this.after(' Added')">Add to cart</button>`,
  "/sale": `<title>Sale</title><body style="font:15px system-ui;margin:24px;background:#fbfaf6"><button style="height:32px">Add to cart</button><h1>Everything is on sale</h1>`,
};

let node: string | null | undefined;
/** The Node that can put the hook in front of the command: not an old one, nor the `node` `bunx --bun` puts first, which is Bun. */
const nodeForTests = (): string | null =>
  (node ??= process.platform === "win32" ? null : ((process.env.PATH ?? "").split(path.delimiter).map((dir) => path.join(dir, "node")).find((bin) => {
    try {
      return existsSync(bin) && execFileSync(bin, ["-e", "if (!process.versions.bun && require('node:module').registerHooks && globalThis.WebSocket) process.stdout.write('yes')"], { encoding: "utf8" }) === "yes";
    } catch {
      return false;
    }
  }) ?? null));
export const canRunTests = (): boolean => nodeForTests() !== null;

/** A repository in `dir` with two end-to-end tests of `site`, or of an app on a `phone`: one passes, the other fails. */
export function plantTests(dir: string, site: string, phone?: DevicePlatform): void {
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  };
  if (phone) {
    write("e2e.config.mjs", `import { mobile } from "@e2e-dev/mobile";\nexport default { engine: mobile({ platform: "${phone}" }) };\n`);
    write("node_modules/@e2e-dev/mobile/package.json", `{"name":"@e2e-dev/mobile","type":"module","exports":"./index.js"}`);
    write("node_modules/@e2e-dev/mobile/index.js", "export const mobile = (options = {}) => options;\n");
    writeFileSync(path.join(dir, "node_modules/phone.mp4"), mp4({ codec: "vp09.0.31.8", setup: new Uint8Array(), width: 720, height: 1600, pictures: [{ key: true, at: 0, data: new Uint8Array(8) }], end: 2_000_000 }));
  } else write("e2e.config.mjs", `import { web } from "@e2e-dev/web";\nexport default { site: ${JSON.stringify(site)}, engine: web() };\n`);
  write(
    "tests/cart.e2e.mjs",
    `import { test } from "e2e";\ntest.describe("cart", () => {\n  test("adds an item", async () => {\n\n  });\n  test("shows the discount", async () => {\n  });\n});\n`,
  );
  write(".gitignore", "node_modules\n");
  write("node_modules/@e2e-dev/web/package.json", `{"name":"@e2e-dev/web","type":"module","exports":"./index.js"}`);
  write("node_modules/@e2e-dev/web/index.js", "export const web = (options = {}) => options;\n");
  const bin = path.join(dir, "node_modules", ".bin", "e2e");
  mkdirSync(path.dirname(bin), { recursive: true });
  // Without its ending, Node takes it for what the nearest package.json says.
  write("node_modules/.bin/package.json", `{"type":"module"}`);
  writeFileSync(bin, readFileSync(path.join(import.meta.dirname, "bun/fixtures/e2e/e2e.mjs"), "utf8").replace(/^#!.*/, `#!${nodeForTests()}`), { mode: 0o755 });
  execFileSync("git", ["init", "-q"], { cwd: dir });
}
