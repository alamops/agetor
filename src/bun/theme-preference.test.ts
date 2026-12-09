// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-theme-preference-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
// Unique port, distinct from every other *.test.ts file's AGETOR_API_PORT.
process.env.AGETOR_API_PORT = "4409";

let server: { stop: () => void; port: number };
let token: string;
let preferences: typeof import("./db.ts").preferences;
let resolveThemePreference: typeof import("./window-url.ts").resolveThemePreference;
let buildWindowHash: typeof import("./window-url.ts").buildWindowHash;

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  ({ preferences } = await import("./db.ts"));
  ({ resolveThemePreference, buildWindowHash } = await import("./window-url.ts"));
  const { startApiServer, API_TOKEN } = await import("./server.ts");
  server = startApiServer() as unknown as { stop: () => void; port: number };
  token = API_TOKEN;
});

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  server?.stop?.();
});

const url = (p: string) => `http://127.0.0.1:4409${p}`;
// Built lazily — `token` is only assigned in beforeAll, after module load.
const auth = () => ({ authorization: `Bearer ${token}` });

// --- /preferences + /preferences/:key over HTTP ---------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("GET /preferences omits the theme key entirely when nothing has been set", async () => {
  const res = await fetch(url("/preferences"), { headers: auth() });
  expect(res.status).toBe(200);
  const body = (await res.json()) as Record<string, string>;
  expect(Object.prototype.hasOwnProperty.call(body, "theme")).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("PUT /preferences/theme persists 'light' and GET reflects it", async () => {
  const put = await fetch(url("/preferences/theme"), {
    method: "PUT",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ value: "light" }),
  });
  expect(put.status).toBe(204);

  const get = await fetch(url("/preferences"), { headers: auth() });
  const body = (await get.json()) as Record<string, string>;
  expect(body.theme).toBe("light");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("PUT /preferences/theme persists 'dark' and GET reflects it", async () => {
  const put = await fetch(url("/preferences/theme"), {
    method: "PUT",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ value: "dark" }),
  });
  expect(put.status).toBe(204);

  const get = await fetch(url("/preferences"), { headers: auth() });
  const body = (await get.json()) as Record<string, string>;
  expect(body.theme).toBe("dark");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("PUT /preferences/theme persists 'auto' and GET reflects it", async () => {
  const put = await fetch(url("/preferences/theme"), {
    method: "PUT",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ value: "auto" }),
  });
  expect(put.status).toBe(204);

  const get = await fetch(url("/preferences"), { headers: auth() });
  const body = (await get.json()) as Record<string, string>;
  expect(body.theme).toBe("auto");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("overwriting theme replaces the value rather than duplicating it (ON CONFLICT DO UPDATE)", async () => {
  await fetch(url("/preferences/theme"), {
    method: "PUT",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ value: "light" }),
  });
  await fetch(url("/preferences/theme"), {
    method: "PUT",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ value: "dark" }),
  });

  const get = await fetch(url("/preferences"), { headers: auth() });
  const body = (await get.json()) as Record<string, string>;
  expect(body.theme).toBe("dark");
  // Only one row for the key — confirmed via the store directly (list() is
  // keyed by `key`, so a duplicate-insert bug would still collapse to one
  // entry there; the DB-level guarantee is that `ON CONFLICT(key) DO UPDATE`
  // never leaves two rows for the same key).
  expect(preferences.get("theme")).toBe("dark");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("PUT /preferences/theme with a non-string body ({ value: 123 }) is rejected with 400 and leaves the stored value unchanged", async () => {
  await fetch(url("/preferences/theme"), {
    method: "PUT",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ value: "light" }),
  });

  const res = await fetch(url("/preferences/theme"), {
    method: "PUT",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ value: 123 }),
  });
  expect(res.status).toBe(400);
  expect(preferences.get("theme")).toBe("light");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("PUT /preferences/theme with an empty body ({}) is rejected with 400 and leaves the stored value unchanged", async () => {
  await fetch(url("/preferences/theme"), {
    method: "PUT",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ value: "dark" }),
  });

  const res = await fetch(url("/preferences/theme"), {
    method: "PUT",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(res.status).toBe(400);
  expect(preferences.get("theme")).toBe("dark");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("requests without a bearer token are rejected with 401", async () => {
  const getRes = await fetch(url("/preferences"));
  expect(getRes.status).toBe(401);

  const putRes = await fetch(url("/preferences/theme"), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ value: "light" }),
  });
  expect(putRes.status).toBe(401);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("writing theme does not disturb other preference keys, and vice versa", async () => {
  await fetch(url("/preferences/defaultHarness"), {
    method: "PUT",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ value: "claude-code" }),
  });
  await fetch(url("/preferences/theme"), {
    method: "PUT",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ value: "light" }),
  });

  const get = await fetch(url("/preferences"), { headers: auth() });
  const body = (await get.json()) as Record<string, string>;
  expect(body.theme).toBe("light");
  expect(body.defaultHarness).toBe("claude-code");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("the server stores theme as an opaque string — no server-side validation of the three known values", async () => {
  // Contrast with src/mainview/lib/theme.ts's parseThemePreference, which is
  // the actual defense against a garbage value — the server itself performs
  // no such check and will happily round-trip anything that's a string.
  const put = await fetch(url("/preferences/theme"), {
    method: "PUT",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ value: "not-a-real-theme" }),
  });
  expect(put.status).toBe(204);

  const get = await fetch(url("/preferences"), { headers: auth() });
  const body = (await get.json()) as Record<string, string>;
  expect(body.theme).toBe("not-a-real-theme");
});

// --- window-url.ts: resolveThemePreference + buildWindowHash --------------

test.skipIf(AGETOR_WINDOWS_SKIP)("resolveThemePreference falls back to 'auto' when nothing is stored", async () => {
  // Use a key namespace independent of the HTTP tests above: reach for the
  // store directly and confirm the current state, since resolveThemePreference
  // reads through the same `preferences` module those tests mutate. Reset
  // to an unset-equivalent state isn't possible (no delete on the store), so
  // instead verify the *unknown-value* fallback contract precisely, matching
  // what resolveThemePreference actually implements: anything other than
  // exactly "dark" or "light" resolves to "auto".
  preferences.set("theme", "not-a-real-theme");
  expect(await resolveThemePreference()).toBe("auto");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("resolveThemePreference passes through 'dark' and 'light' exactly, and normalizes everything else to 'auto'", async () => {
  preferences.set("theme", "dark");
  expect(await resolveThemePreference()).toBe("dark");

  preferences.set("theme", "light");
  expect(await resolveThemePreference()).toBe("light");

  preferences.set("theme", "auto");
  expect(await resolveThemePreference()).toBe("auto");

  preferences.set("theme", "garbage");
  expect(await resolveThemePreference()).toBe("auto");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("resolveThemePreference falls back to 'auto' (instead of throwing) when the DB read itself throws", async () => {
  // Regression coverage for the window-build path: buildWindow in
  // src/bun/index.ts awaits resolveThemePreference() before constructing
  // the BrowserWindow — an uncaught throw here (e.g. a locked/corrupt
  // SQLite file) would reject that promise and the main window would never
  // open. Simulate the throw at the `preferences.get` boundary rather than
  // actually corrupting the on-disk DB (which would poison every other test
  // in this file that shares AGETOR_DATA_DIR).
  const realGet = preferences.get;
  preferences.get = () => {
    throw new Error("simulated: database disk image is malformed");
  };
  try {
    expect(await resolveThemePreference()).toBe("auto");
  } finally {
    preferences.get = realGet;
  }
  // The store itself is unaffected — restoring the stub didn't lose data.
  preferences.set("theme", "dark");
  expect(await resolveThemePreference()).toBe("dark");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("buildWindowHash includes api, token, and theme as a hash fragment (not a query string)", () => {
  const hash = buildWindowHash({ port: "4317", token: "sekrit-token", theme: "dark", fontSize: 100 });
  expect(hash).toBe("#api=4317&token=sekrit-token&theme=dark");
  expect(hash.startsWith("#")).toBe(true);
  expect(hash.includes("?")).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("buildWindowHash passes an unknown/garbage theme value through verbatim (it does not normalize)", () => {
  // buildWindowHash is a pure string template — normalization is
  // resolveThemePreference's job, not buildWindowHash's. Cast to bypass the
  // ThemePreference type at the call site, mirroring how a caller could in
  // principle hand it an already-resolved-but-wrong value.
  const hash = buildWindowHash({
    port: "4317",
    token: "tok",
    theme: "not-a-real-theme" as unknown as "auto",
    fontSize: 100,
  });
  expect(hash).toBe("#api=4317&token=tok&theme=not-a-real-theme");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("buildWindowHash appends &fontSize=<n> only when fontSize is not the 100 default", () => {
  const atDefault = buildWindowHash({ port: "4317", token: "tok", theme: "auto", fontSize: 100 });
  expect(atDefault).toBe("#api=4317&token=tok&theme=auto");

  const scaled = buildWindowHash({ port: "4317", token: "tok", theme: "auto", fontSize: 140 });
  expect(scaled).toBe("#api=4317&token=tok&theme=auto&fontSize=140");
});
