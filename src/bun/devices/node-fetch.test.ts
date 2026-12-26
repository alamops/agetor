import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { childEnv } from "../core-spawn.ts";
import { fetchAsNode } from "./node-fetch.ts";

const DIR = mkdtempSync(path.join(tmpdir(), "agetor-node-fetch-"));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

test.skipIf(process.platform === "win32")("a program started with it is told of a refused connection as Node tells it, and of nothing else", async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Response("here") });
  const script = path.join(DIR, "ask.mjs");
  writeFileSync(script, `const say = (e) => [e.name, e.message, e.cause?.code ?? null];
const called = AbortSignal.abort(new Error("called off"));
console.log(JSON.stringify([
  await (await fetch(process.argv[2])).text(),
  await fetch("http://127.0.0.1:1/").catch(say),
  await fetch(process.argv[2], { signal: called }).catch((e) => e === called.reason),
]));`);
  try {
    const proc = Bun.spawn([process.execPath, script, server.url.href], { env: childEnv(fetchAsNode(DIR)), stdout: "pipe", stderr: "inherit" });
    expect(JSON.parse(await new Response(proc.stdout).text())).toEqual(["here", ["TypeError", "fetch failed", "ECONNREFUSED"], true]);
  } finally {
    await server.stop(true);
  }
});

test("a folder with a space in its name can't be told to Bun", () => {
  expect(fetchAsNode(path.join(DIR, "a b"))).toEqual({});
});
