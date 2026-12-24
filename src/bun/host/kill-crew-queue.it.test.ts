// The queue of a v2 project (docs/architecture/crews.md#the-queue) over a real crash: the core is killed with one task
// running on a real host and two in line. The next core picks the running one up again, counts it, and starts the two
// others one after another in the order they were asked for.
const WINDOWS_SKIP = process.platform === "win32";

import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createKill1Harness } from "./kill1-test-util.ts";

const H = await createKill1Harness({ prefix: "k1q-", port: 4574 });

afterEach(() => H.afterCase());
afterAll(() => H.afterFile());

test.skipIf(WINDOWS_SKIP)("a killed core with one task running and two waiting: the next one keeps the line and its order", async () => {
  const first = await H.startCore();
  await H.enableHarnesses(["codex"]);
  const workdir = path.join(H.ROOT, "queue");
  mkdirSync(workdir);
  expect((await H.api("POST", "/projects", { path: workdir })).status).toBe(200);
  const crew = await H.api<{ id: string }>("POST", "/crews", { name: "Queue", folders: [{ path: workdir }], maxParallel: 1 });
  expect(crew.status).toBe(201);

  const make = async (name: string): Promise<string> => {
    const res = await H.api<{ id: string }>("POST", "/tasks", {
      title: name, agent: "codex", workdir, isolation: "none", crewId: crew.json.id, prompt: `work-codex __kill1_gate_${name}__ __kill1_after_2__`,
    });
    expect(res.status).toBe(200);
    return res.json.id;
  };
  const [running, later, sooner] = [await make("run"), await make("later"), await make("sooner")];
  await H.startTask(running);
  const host = await H.untilHostWithAgent(running);
  for (const [id, position] of [[sooner, 1], [later, 2]] as const) {
    expect((await H.api("POST", `/tasks/${id}/start`)).json).toEqual({ queued: true, position });
  }

  await H.killCore(first);
  H.expectRunningWithoutCore(host);
  await H.startCore();
  // Longer than the queue's own recheck, so a line that didn't count the run it picked up would show here.
  await Bun.sleep(6_000);
  expect(await H.columnOf(running)).toBe("running");
  expect(H.runsOf(running)).toHaveLength(1);
  for (const id of [sooner, later]) expect(H.runsOf(id)).toEqual([]);

  H.openGate("run");
  await H.untilReview(running);
  await H.untilHostWithAgent(sooner);
  expect(H.runsOf(later)).toEqual([]);
  H.openGate("sooner");
  await H.untilReview(sooner);
  await H.untilHostWithAgent(later);
  H.openGate("later");
  await H.untilReview(later);
  for (const id of [running, sooner, later]) {
    expect(H.runsOf(id).map((r) => r.status)).toEqual(["succeeded"]);
    expect([200, 204]).toContain((await H.api("DELETE", `/tasks/${id}`)).status);
  }
}, 170_000);
