// `POST /harnesses/:id/usage/refresh`: a bare call forces a fresh read,
// `?force=0` keeps the provider's freshness floor (and, below it, reads
// without the forced call's consent), and the route stays desktop-only.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestDataDir } from "./test-data-dir.ts";
import type { HarnessQuota } from "../shared/types.ts";
import type { UsageProviderOpts } from "./usage/poller.ts";

// Top-level: db.ts captures AGETOR_DATA_DIR at first import.
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-server-usage-refresh-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
const PRIOR_API_PORT = process.env.AGETOR_API_PORT;
process.env.AGETOR_API_PORT = "5232";

const HARNESS = "antigravity";

let server: { stop: (close?: boolean) => void } | null = null;
let master = "";
let cli = "";
let restoreHarnesses: () => void = () => {};
let calls: Array<UsageProviderOpts | undefined> = [];

function quota(fetchedAtMs: number, planType: string): HarnessQuota {
  return { harnessId: HARNESS, kind: "antigravity", planType, status: "ok", source: "api", fetchedAtMs, meters: [], reason: null };
}

beforeAll(async () => {
  const db = await import("./db.ts");
  const { snapshotHarnessState } = await import("./test-harness-state.ts");
  restoreHarnesses = snapshotHarnessState();
  db.harnesses.setEnabled(HARNESS, true);
  const poller = await import("./usage/poller.ts");
  poller.__setUsageProviderForTest("antigravity", async (_h, opts) => {
    calls.push(opts);
    return quota(Date.now(), "fresh");
  });
  const { startApiServer } = await import("./server.ts");
  const { API_TOKEN, CLI_TOKEN } = await import("./api-config.ts");
  server = startApiServer() as unknown as { stop: (close?: boolean) => void };
  master = API_TOKEN;
  cli = CLI_TOKEN;
});

afterAll(async () => {
  server?.stop(true);
  const poller = await import("./usage/poller.ts");
  poller.__setUsageProviderForTest("antigravity", null);
  poller.__resetIdeReadConsentForTest();
  restoreHarnesses();
  if (PRIOR_API_PORT === undefined) delete process.env.AGETOR_API_PORT;
  else process.env.AGETOR_API_PORT = PRIOR_API_PORT;
  rmTestDataDir(DATA_DIR);
});

beforeEach(async () => {
  calls = [];
  const poller = await import("./usage/poller.ts");
  poller.__resetIdeReadConsentForTest();
});

/** Store a snapshot of the given age, as an earlier refresh would have. */
async function seed(ageMs: number): Promise<void> {
  const { harnessUsage } = await import("./db.ts");
  harnessUsage.upsert(quota(Date.now() - ageMs, "cached"));
}

function refresh(query: string, token = master, id = HARNESS): Promise<Response> {
  return fetch(`http://127.0.0.1:5232/harnesses/${id}/usage/refresh${query}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
}

test("?force=0 serves a snapshot inside the floor without reading again", async () => {
  await seed(1_000);
  const res = await refresh("?force=0");
  expect(res.status).toBe(200);
  expect((await res.json()).planType).toBe("cached");
  expect(calls).toEqual([]);
});

test("?force=0 reads again past the floor, as a non-forced read", async () => {
  await seed(60 * 60_000);
  const res = await refresh("?force=0");
  expect(res.status).toBe(200);
  expect((await res.json()).planType).toBe("fresh");
  expect(calls).toEqual([{ allowIdeRead: false }]);
});

test("a bare POST and ?force=1 are forced: the floor is skipped", async () => {
  for (const query of ["", "?force=1"]) {
    calls = [];
    await seed(1_000);
    const res = await refresh(query);
    expect(res.status).toBe(200);
    expect((await res.json()).planType).toBe("fresh");
    expect(calls).toEqual([{ allowIdeRead: true }]);
  }
});

test("any other force value is 400 and nothing is read", async () => {
  await seed(60 * 60_000);
  for (const query of ["?force=false", "?force=", "?force=no"]) {
    const res = await refresh(query);
    expect(res.status).toBe(400);
  }
  expect(calls).toEqual([]);
});

test("an unknown harness is 404", async () => {
  const res = await refresh("?force=0", master, "no-such-harness");
  expect(res.status).toBe(404);
});

test("the CLI token is refused, forced or not", async () => {
  await seed(60 * 60_000);
  for (const query of ["", "?force=0"]) {
    const res = await refresh(query, cli);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("desktop-only");
  }
  expect(calls).toEqual([]);
});
