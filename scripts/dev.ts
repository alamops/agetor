#!/usr/bin/env bun
/**
 * Cross-platform `bun run dev` / `bun run dev:hmr` launcher.
 *
 * The old package scripts used POSIX inline env assignments
 * (`AGETOR_DATA_DIR="$HOME/.agetor-dev" … electrobun …`), which cmd.exe does
 * not parse. This launcher sets the same defaults in the Bun parent and keeps
 * dev and release state separate at `~/.agetor-dev`.
 */

import { homedir } from "node:os";
import path from "node:path";
import { DEV_API_PORT } from "../src/bun/dev-defaults.ts";
import { superviseDev } from "./dev-supervise.ts";

const HMR = process.argv.includes("--hmr");

process.env.AGETOR_DATA_DIR ??= path.join(homedir(), ".agetor-dev");
process.env.AGETOR_API_PORT ??= String(DEV_API_PORT);

function run(argv: string[], opts: { env?: Record<string, string | undefined> } = {}) {
  return Bun.spawn(argv, {
    stdio: ["inherit", "inherit", "inherit"],
    env: { ...process.env, ...opts.env },
  });
}

const daemon = run(["bun", "run", "vendor:daemon"]);
const daemonCode = await daemon.exited;
if (daemonCode !== 0) process.exit(daemonCode ?? 1);

const ELECTROBUN = ["bun", "node_modules/electrobun/bin/electrobun.cjs", "dev", "--watch"];
const VITE = ["bun", "node_modules/vite/bin/vite.js", "--port", "5173"];

if (!HMR) {
  const app = run(ELECTROBUN);
  process.exit((await app.exited) ?? 0);
}

const vite = run(VITE);
const app = run(ELECTROBUN);
const stop = () => {
  try { vite.kill(); } catch { /* already gone */ }
  try { app.kill(); } catch { /* already gone */ }
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
// Whichever child leaves first takes the other with it: `Promise.all` here kept the launcher (and Vite) alive after
// Cmd+Q ended the app.
process.exit(await superviseDev(vite, app));
