/**
 * `api.refreshHarnessUsage`: forced by default (the Refresh button), and
 * `?force=0` for the on-demand read the Harnesses panel makes when it opens.
 * Asserted on the wire against a stubbed fetch (the boundary).
 */
import { afterEach, expect, test } from "bun:test";
import { api } from "./api.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function stub(): string[] {
  const calls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith("/health")) return new Response("{}", { status: 200 });
    calls.push(`${init?.method ?? "GET"} ${u}`);
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  return calls;
}

test("a plain refresh sends no force parameter", async () => {
  const calls = stub();
  await api.refreshHarnessUsage("acct 1");
  await api.refreshHarnessUsage("acct 1", { force: true });
  expect(calls).toHaveLength(2);
  for (const call of calls) {
    expect(call).toStartWith("POST ");
    expect(call).toEndWith("/harnesses/acct%201/usage/refresh");
  }
});

test("force: false asks with ?force=0", async () => {
  const calls = stub();
  await api.refreshHarnessUsage("antigravity", { force: false });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toEndWith("/harnesses/antigravity/usage/refresh?force=0");
});
