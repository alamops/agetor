import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_UPDATE_BASE_URL,
  MIN_WINDOWS_BUN_VERSION,
  UpdateBaseUrlError,
  WINDOWS_BUN_VERSION,
  buildChannelFromArgv,
  bunVersionFor,
  compareVersions,
  resolveUpdateBaseUrl,
} from "./build-channel.ts";

describe("the Windows Bun version (P23)", () => {
  test("the pin is the newest tested Bun and never older than 1.3.14", () => {
    expect(WINDOWS_BUN_VERSION).toBe("1.4.5");
    expect(compareVersions(WINDOWS_BUN_VERSION, MIN_WINDOWS_BUN_VERSION)).toBeGreaterThanOrEqual(0);
    expect(MIN_WINDOWS_BUN_VERSION).toBe("1.3.14");
  });

  test("Windows bundles the pin; macOS and Linux keep Electrobun's own", () => {
    expect(bunVersionFor("win32")).toBe("1.4.5");
    expect(bunVersionFor("darwin")).toBeUndefined();
    expect(bunVersionFor("linux")).toBeUndefined();
  });

  test("a version another change already set wins on Windows only when it is newer", () => {
    expect(bunVersionFor("win32", "1.4.9")).toBe("1.4.9");
    expect(bunVersionFor("win32", "1.4.5")).toBe("1.4.5");
    expect(bunVersionFor("win32", "1.3.13")).toBe("1.4.5"); // older than the pin: the pin wins
    expect(bunVersionFor("win32", "1.10.0")).toBe("1.10.0"); // numeric, not string, comparison
    expect(bunVersionFor("darwin", "1.3.13")).toBe("1.3.13"); // untouched elsewhere
  });

  test("compareVersions compares numbers, not text, and says NaN for what it cannot read", () => {
    expect(compareVersions("1.10.0", "1.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.4", "1.4.0")).toBe(0);
    expect(compareVersions("1.3.14", "1.4.5")).toBeLessThan(0);
    expect(compareVersions("1.4.5-canary", "1.4.5")).toBeNaN();
  });
});

describe("buildChannelFromArgv", () => {
  test("reads --env like Electrobun does; anything else is dev", () => {
    expect(buildChannelFromArgv(["bun", "electrobun", "build", "--env=canary"])).toBe("canary");
    expect(buildChannelFromArgv(["build", "--env=stable"])).toBe("stable");
    expect(buildChannelFromArgv(["build"])).toBe("dev");
    expect(buildChannelFromArgv(["build", "--env=prod"])).toBe("dev");
    expect(buildChannelFromArgv(["build", "--env="])).toBe("dev");
  });
});

describe("resolveUpdateBaseUrl (P24)", () => {
  test("with no variable every channel uses the GitHub address", () => {
    for (const channel of ["dev", "canary", "stable"] as const) {
      expect(resolveUpdateBaseUrl({ env: {}, channel }).url).toBe(DEFAULT_UPDATE_BASE_URL);
      expect(resolveUpdateBaseUrl({ env: { AGETOR_UPDATE_BASE_URL: "  " }, channel }).url).toBe(DEFAULT_UPDATE_BASE_URL);
    }
  });

  test("a canary build takes the address, without a trailing slash", () => {
    const env = { AGETOR_UPDATE_BASE_URL: "https://updates.example.com/canary/" };
    expect(resolveUpdateBaseUrl({ env, channel: "canary" }).url).toBe("https://updates.example.com/canary");
    expect(resolveUpdateBaseUrl({ env: { AGETOR_UPDATE_BASE_URL: "http://localhost:8080//" }, channel: "canary" }).url).toBe("http://localhost:8080");
  });

  test("a stable build refuses it, with a message that says what to do", () => {
    const env = { AGETOR_UPDATE_BASE_URL: "https://updates.example.com" };
    expect(() => resolveUpdateBaseUrl({ env, channel: "stable" })).toThrow(UpdateBaseUrlError);
    expect(() => resolveUpdateBaseUrl({ env, channel: "stable" })).toThrow(/stable build.*canary/);
  });

  test("a release build on the default channel refuses it too; a plain dev build ignores it with a warning", () => {
    const env = { AGETOR_UPDATE_BASE_URL: "https://updates.example.com" };
    expect(() => resolveUpdateBaseUrl({ env: { ...env, AGETOR_RELEASE_BUILD: "1" }, channel: "dev" })).toThrow(/release build/);
    const dev = resolveUpdateBaseUrl({ env, channel: "dev" });
    expect(dev.url).toBe(DEFAULT_UPDATE_BASE_URL);
    expect(dev.warning).toContain("ignored");
  });

  test("an address that is not https (outside localhost), carries credentials, a query or a fragment, or is not a URL fails the build", () => {
    for (const bad of ["http://updates.example.com", "ftp://x.example.com", "https://user:pw@x.example.com", "https://x.example.com/?a=1", "https://x.example.com/#f", "not a url"]) {
      expect(() => resolveUpdateBaseUrl({ env: { AGETOR_UPDATE_BASE_URL: bad }, channel: "canary" }), bad).toThrow(UpdateBaseUrlError);
    }
  });
});

describe("electrobun.config.ts", () => {
  const root = path.resolve(import.meta.dir, "..");
  const tmp = mkdtempSync(path.join(tmpdir(), "agt-cfg-"));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  async function load(channel: string, env: Record<string, string>) {
    const script = path.join(tmp, "load-config.ts");
    writeFileSync(script, `const c = (await import(${JSON.stringify(path.join(root, "electrobun.config.ts"))})).default; console.log(JSON.stringify({ url: c.release.baseUrl }));`);
    const proc = Bun.spawn([process.execPath, script, `--env=${channel}`], {
      cwd: root,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code: await proc.exited, out, err };
  }

  test("a canary build takes the address from the variable and a stable build stops with a clear message", async () => {
    const canary = await load("canary", { AGETOR_UPDATE_BASE_URL: "https://updates.example.com/c" });
    expect(canary.code).toBe(0);
    expect(JSON.parse(canary.out.trim())).toEqual({ url: "https://updates.example.com/c" });

    const stable = await load("stable", { AGETOR_UPDATE_BASE_URL: "https://updates.example.com/c" });
    expect(stable.code).toBe(1);
    expect(stable.out).toBe("");
    expect(stable.err).toContain("AGETOR_UPDATE_BASE_URL is set, but this is a stable build");

    const plain = await load("stable", {});
    expect(plain.code).toBe(0);
    expect(JSON.parse(plain.out.trim())).toEqual({ url: DEFAULT_UPDATE_BASE_URL });
  });
});
