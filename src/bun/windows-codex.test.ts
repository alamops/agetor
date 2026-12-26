import { describe, expect, test } from "bun:test";
import { createCodexLookup, parseCodexPackages, WINDOWS_CODEX_TTL_MS } from "./windows-codex.ts";

const KEY = "HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages";
const pkg = (name: string) => [
  `${KEY}\\${name}`,
  `    PackageRootFolder    REG_SZ    C:\\Program Files\\WindowsApps\\${name}`,
  "",
];
const OLD = "OpenAI.Codex_26.1000.1.0_x64__2p2nqsd0c76g0";
const NEW = "OpenAI.Codex_26.1218.5643.0_x64__2p2nqsd0c76g0";
const exe = (name: string) => `C:\\Program Files\\WindowsApps\\${name}\\app\\resources\\codex.exe`;
const FALLBACK = "C:\\Users\\me\\.codex\\.sandbox-bin\\codex.exe";

test("parseCodexPackages keeps only Codex packages, newest version first", () => {
  const out = ["", ...pkg("Other.App_1.0.0_x64__abc"), ...pkg(OLD), ...pkg(NEW)].join("\r\n");
  expect(parseCodexPackages(out)).toEqual([exe(NEW), exe(OLD)]);
  expect(parseCodexPackages("")).toEqual([]);
});

describe("createCodexLookup", () => {
  function setup(files: string[]) {
    const state = { now: 0, queries: 0, out: pkg(OLD).join("\r\n"), files: new Set(files), fail: false };
    const lookup = createCodexLookup({
      query: async () => {
        state.queries++;
        if (state.fail) throw new Error("reg.exe failed");
        return state.out;
      },
      exists: (f) => state.files.has(f),
      fallbackBin: FALLBACK,
      now: () => state.now,
    });
    return { state, lookup };
  }

  test("a warmed lookup answers from memory and does not query again until it is stale", async () => {
    const { state, lookup } = setup([exe(OLD)]);
    await lookup.refresh();
    expect(lookup.find()).toBe(exe(OLD));
    expect(lookup.find()).toBe(exe(OLD));
    expect(state.queries).toBe(1);
    state.now = WINDOWS_CODEX_TTL_MS;
    expect(lookup.find()).toBe(exe(OLD));
    expect(state.queries).toBe(2);
  });

  test("a Codex update that moved the package is picked up without waiting for the answer to go stale", async () => {
    const { state, lookup } = setup([exe(OLD)]);
    await lookup.refresh();
    state.files = new Set([exe(NEW)]);
    state.out = pkg(NEW).join("\r\n");
    state.now = 5_000;
    expect(lookup.find()).toBeNull();
    await lookup.refresh();
    expect(lookup.find()).toBe(exe(NEW));
    expect(state.queries).toBe(2);
  });

  test("falls back to the user's own copy, and a failed query keeps the last answer", async () => {
    const { state, lookup } = setup([FALLBACK]);
    await lookup.refresh();
    expect(lookup.find()).toBe(FALLBACK);
    state.files.add(exe(OLD));
    state.fail = true;
    await lookup.refresh();
    expect(lookup.find()).toBe(exe(OLD));
  });

  test("null when nothing is installed", async () => {
    const { lookup } = setup([]);
    await lookup.refresh();
    expect(lookup.find()).toBeNull();
  });
});
