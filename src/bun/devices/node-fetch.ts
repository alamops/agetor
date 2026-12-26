// agent-device knows by what Node's `fetch` says whether the small app that
// taps on iOS got a command at all: only then does it start that app again and
// ask it once more. Bun 1.3 says it in other words
// (docs/architecture/devices.md#agents).

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const AS_NODE = `const own = globalThis.fetch;
const CODES = { ConnectionRefused: "ECONNREFUSED", ConnectionClosed: "ECONNRESET" };
globalThis.fetch = Object.assign(async (...args) => {
  try {
    return await own(...args);
  } catch (e) {
    // Not what was called off, nor a wrong address.
    if (typeof e?.code !== "string" || e.code.startsWith("ERR_")) throw e;
    const code = CODES[e.code] ?? e.code;
    throw new TypeError("fetch failed", { cause: Object.assign(new Error(code + ": " + e.message), { code }) });
  }
}, own);
`;

/** What makes a Bun that is started with it say it as Node does. `folder`: where a file for it may be. */
export function fetchAsNode(folder: string): { BUN_OPTIONS?: string } {
  const file = path.join(folder, "fetch.js");
  // Bun takes a space for the end of an option, whatever stands around it.
  if (/\s/.test(file)) return {};
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(file, AS_NODE, { mode: 0o600 });
  return { BUN_OPTIONS: `--preload=${file}` };
}
