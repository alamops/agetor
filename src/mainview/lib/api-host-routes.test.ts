/**
 * The client calls the agent-host UI makes (docs/plans/agent-host-claude-sdk.md T63): `POST /app/force-quit {tasks}`,
 * the subagent Stop, and the background-task routes. Asserted against a stubbed fetch (the boundary): method, path,
 * body, and that a refusal surfaces the core's message.
 */
import { afterEach, expect, test } from "bun:test";
import { api, ApiError } from "./api.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function stub(respond: () => Response): Array<{ method: string; url: string; body: string | null }> {
  const calls: Array<{ method: string; url: string; body: string | null }> = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith("/health")) return new Response("{}", { status: 200 });
    calls.push({ method: init?.method ?? "GET", url: u, body: typeof init?.body === "string" ? init.body : null });
    return respond();
  }) as unknown as typeof fetch;
  return calls;
}
const ok = () => new Response(JSON.stringify({ ok: true }), { status: 200 });

test("forceQuit sends the chosen `tasks` value, and `completely` only when the request carried it", async () => {
  const calls = stub(ok);
  await api.forceQuit({ tasks: "keep" });
  await api.forceQuit({ tasks: "stop", completely: true });
  await api.forceQuit({ tasks: "keep", completely: false });
  expect(calls.map((c) => [c.method, c.url.endsWith("/app/force-quit"), JSON.parse(c.body!)])).toEqual([
    ["POST", true, { tasks: "keep" }],
    ["POST", true, { tasks: "stop", completely: true }],
    ["POST", true, { tasks: "keep" }],
  ]);
});

test("stopSubagent posts to the subagent's stop route with both ids encoded, once", async () => {
  const calls = stub(ok);
  await api.stopSubagent("t 1", "a/1");
  expect(calls).toHaveLength(1);
  expect(calls[0]!.method).toBe("POST");
  expect(calls[0]!.url).toEndWith("/tasks/t%201/subagents/a%2F1/stop");
});

test("a refused stop throws the core's message and status", async () => {
  stub(() => new Response(JSON.stringify({ error: "reconnecting to the agent host — try again in a moment" }), { status: 503 }));
  const err = await api.stopSubagent("t1", "a1").catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).status).toBe(503);
  expect((err as ApiError).message).toContain("reconnecting");
});

test("background tasks: list with GET, stop one with POST", async () => {
  const calls = stub(() => new Response(JSON.stringify({ tasks: [], wakeups: 0 }), { status: 200 }));
  expect(await api.listBackgroundTasks("t1")).toEqual({ tasks: [], wakeups: 0 });
  await api.stopBackgroundTask("t1", "b 1");
  expect(calls.map((c) => `${c.method} ${c.url.replace(/^.*\/tasks/, "/tasks")}`)).toEqual([
    "GET /tasks/t1/background-tasks",
    "POST /tasks/t1/background-tasks/b%201/stop",
  ]);
});
