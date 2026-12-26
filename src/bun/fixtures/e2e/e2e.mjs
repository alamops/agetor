#!/usr/bin/env node
// Stands in for the `e2e` command in tests: it reads the config and drives the
// page its two tests need over the address the config's `web()` gives, and it
// reports like e2e 0.26. `__SLOW__` in the config's folder keeps it going until
// it is stopped. With an engine from `mobile()` it says which phone it was
// given, and has a video it made there.

import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const value = (name) => args[args.indexOf(name) + 1];
const only = args.slice(args.indexOf("--") + 1);
const { site, engine } = (await import(pathToFileURL(path.resolve(value("--config"))))).default;
const results = path.join(value("--output"), "results");
const FILE = "tests/cart.e2e.mjs";
const TESTS = [
  { line: 3, title: "adds an item", page: "/" },
  { line: 6, title: "shows the discount", page: "/sale" },
].filter((t) => only.length === 0 || only.some((o) => o === FILE || o === `${FILE}:${t.line}`));

// A server its config started and didn't end, with the same pipes.
if (existsSync("__LEAVES__")) spawn("sleep", ["30"], { stdio: ["ignore", "inherit", "inherit"], detached: true }).unref();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
process.on("SIGINT", () => process.exit(130));
if (engine.platform) {
  while (existsSync("__SLOW__")) await wait(100);
  mkdirSync(results, { recursive: true });
  const run = TESTS.map((t, i) => {
    const ok = i === 0;
    const file = `video-${i}.mp4`;
    if (value("--video") === "on") copyFileSync("node_modules/phone.mp4", path.join(results, file));
    console.error(`  ${ok ? "✓" : "×"} |phone| ${FILE} > cart > ${t.title} 20ms`);
    return {
      id: `test-${t.line}`, testId: `test-${t.line}`, file: FILE, titlePath: ["cart", t.title], targetId: "phone", status: ok ? "passed" : "failed", source: { file: FILE, line: t.line },
      attempts: [{
        startedAt: new Date().toISOString(), durationMs: 20, steps: [{ kind: "action", api: "app.open", label: `on ${engine.device}`, status: ok ? "passed" : "failed", durationMs: 20 }],
        artifacts: [{ id: "v", kind: "video", mediaType: "video/mp4", path: file }],
        ...(ok ? {} : { error: { message: "Not found" }, failure: { url: "com.acme.shop / Cart", viewport: { width: 360, height: 800 } } }),
      }],
    };
  });
  await wait(300);
  console.log(JSON.stringify({ run: { targets: [{ id: "phone", platform: engine.platform }], results: run, errors: [] } }));
  process.exit(1);
}
if (!engine.connect) {
  console.error("There is no browser to connect to.");
  process.exit(1);
}

const line = new WebSocket(engine.connect.cdpEndpoint());
await new Promise((r, no) => ((line.onopen = r), (line.onerror = no)));
let last = 0;
const asked = new Map();
line.onmessage = ({ data }) => {
  const m = JSON.parse(data);
  if (m.error) console.error(m.error.message);
  asked.get(m.id)?.(m.result);
};
const ask = (method, params = {}, sessionId) => new Promise((r) => (asked.set(++last, r), line.send(JSON.stringify({ id: last, method, params, sessionId }))));

const run = [];
for (const [i, t] of TESTS.entries()) {
  const startedAt = new Date();
  const { browserContextId } = await ask("Target.createBrowserContext");
  const { targetId } = await ask("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await ask("Target.attachToTarget", { targetId, flatten: true });
  await ask("Emulation.setDeviceMetricsOverride", { width: 800, height: 600, deviceScaleFactor: 1, mobile: false }, sessionId);
  await ask("Page.navigate", { url: site + t.page }, sessionId);
  const read = async (expression) => (await ask("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId))?.result.value;
  // A new Chrome can take seconds to draw its first page, and one that was never drawn has no video.
  await wait(200);
  await read("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(0))))");
  await wait(700);
  const steps = [{ kind: "action", api: "app.open", label: t.page, status: "passed", durationMs: 40 }];
  const [x, y] = [60, 40];
  await ask("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sessionId);
  for (const type of ["mousePressed", "mouseReleased"]) await ask("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, sessionId);
  steps.push({ kind: "action", api: "locator.tap", label: "getByRole('button', { name: 'Add to cart' })", status: "passed", durationMs: 12 });
  while (existsSync("__SLOW__")) await wait(100);
  await wait(300);
  const ok = (await read("document.title")) === "Added";
  steps.push({ kind: "assertion", api: "expect.toBeVisible", label: `getByText('${ok ? "Added" : "Discount"}')`, status: ok ? "passed" : "failed", durationMs: 300 });
  const file = `shot-${i}.png`;
  if (!ok) {
    const { data } = await ask("Page.captureScreenshot", {}, sessionId);
    mkdirSync(results, { recursive: true });
    writeFileSync(path.join(results, file), Buffer.from(data, "base64"));
  }
  const url = await read("location.href");
  await ask("Target.disposeBrowserContext", { browserContextId });
  const durationMs = Date.now() - startedAt;
  console.error(`  ${ok ? "✓" : "×"} |web| ${FILE} > cart > ${t.title} ${durationMs}ms`);
  run.push({
    id: `test-${t.line}`, testId: `test-${t.line}`, file: FILE, titlePath: ["cart", t.title], targetId: "web", status: ok ? "passed" : "failed", source: { file: FILE, line: t.line },
    attempts: [{
      startedAt: startedAt.toISOString(), durationMs, steps,
      artifacts: ok ? [] : [{ id: "a1", kind: "screenshot", mediaType: "image/png", path: file }],
      ...(ok ? {} : { error: { message: "Expected getByText('Discount') to be visible", source: { file: FILE, line: t.line + 1 } }, failure: { url, viewport: { width: 800, height: 600 }, screenshot: "a1" } }),
    }],
  });
}
line.close();
console.log(JSON.stringify({ run: { results: run, errors: [] } }));
process.exit(run.some((r) => r.status === "failed") ? 1 : 0);
