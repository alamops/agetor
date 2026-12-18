#!/usr/bin/env bun
/**
 * Boot smoke test for a built Linux app (`release-linux.yml`, or by hand):
 *
 *   bun scripts/linux-smoke.ts artifacts-linux/stable-linux-x64-Agetor.tar.zst
 *
 * Unpacks the updater bundle, starts its launcher under a virtual display
 * (`xvfb-run`) with a throwaway HOME and API port, and passes when the core
 * answers `GET /health` and the main window was created. It needs WebKitGTK
 * 4.1 and xvfb installed; it touches nothing outside its temporary folder.
 * docs/architecture/linux.md.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractLinuxBundle } from "./verify-release.ts";

const bundle = process.argv[2];
if (!bundle) {
  console.error("usage: bun scripts/linux-smoke.ts <path to *-linux-*-Agetor.tar.zst>");
  process.exit(2);
}
if (process.platform !== "linux") {
  console.error("[linux-smoke] runs on Linux only");
  process.exit(2);
}

const BOOT_BUDGET_MS = 120_000;
const port = String(20_000 + Math.floor(Math.random() * 20_000));
const { root, app } = await extractLinuxBundle(bundle);
const home = mkdtempSync(join(tmpdir(), "agt-linux-smoke-home-"));
let log = "";

// A new session (`detached`), so the launcher, its Bun child and the X server end together.
const proc = Bun.spawn(["xvfb-run", "-a", "-s", "-screen 0 1400x900x24", join(app, "bin", "launcher")], {
  cwd: join(app, "bin"),
  // AGETOR_DATA_DIR is set too, or an inherited one would point the smoke app at a real data folder (and its CLI credentials).
  env: {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    AGETOR_DATA_DIR: join(home, ".agetor"),
    AGETOR_API_PORT: port,
  },
  stdin: "ignore",
  stdout: "pipe",
  stderr: "pipe",
  detached: true,
});
for (const stream of [proc.stdout, proc.stderr]) {
  void (async () => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      log += decoder.decode(value, { stream: true });
    }
  })();
}

let healthy = false;
const deadline = Date.now() + BOOT_BUDGET_MS;
while (Date.now() < deadline && proc.exitCode === null) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
    if (res.ok && log.includes("main window ready")) {
      healthy = true;
      break;
    }
  } catch {
    // not listening yet
  }
  await Bun.sleep(1000);
}

try {
  process.kill(-proc.pid, "SIGTERM");
} catch {
  // already gone
}
await Promise.race([proc.exited, Bun.sleep(10_000)]);
try {
  process.kill(-proc.pid, "SIGKILL");
} catch {
  // already gone
}
rmSync(root, { recursive: true, force: true });
rmSync(home, { recursive: true, force: true });

console.log(log.split("\n").filter((l) => (l.includes("[agetor]") && !l.includes("applied migrations")) || /error/i.test(l)).slice(0, 40).join("\n"));
if (!healthy) {
  console.error(`[linux-smoke] the app did not answer /health with its window up within ${BOOT_BUDGET_MS / 1000}s`);
  console.error(log.slice(-4000));
  process.exit(1);
}
console.log("[linux-smoke] the app booted: /health answered and the main window is up");
