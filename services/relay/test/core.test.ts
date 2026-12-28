/** A real headless Agetor core and the headless phone, each at its end of the relay as it runs on Cloudflare. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { DEFAULT_RELAY_LIMITS, type TestRelay } from "../../../packages/remote-protocol/src/test-relay.ts";
import { connectDevice, startCore, until, type CoreHandle } from "../../../src/bun/remote/it/harness.ts";
import { startRelay } from "./start.ts";

let core: CoreHandle;
let relay: Awaited<ReturnType<typeof startRelay>>;

/** Only its address and `stop` are used here: nobody can look inside the real relay. */
const outside = (r: typeof relay): TestRelay => {
  const inside = () => {
    throw new Error("the relay can only be seen from outside");
  };
  return { url: r.url, port: Number(new URL(r.url).port), limits: DEFAULT_RELAY_LIMITS, stats: inside, sweep: inside, mailboxes: inside, dropConnections: inside, stop: () => undefined };
};

/** The core joins its mailboxes a moment after it answers, and again after a restart. */
const connect = async (i: number) => {
  let error: unknown;
  await until(() => connectDevice(core, i).then(() => true, (e: unknown) => ((error = e), false)), 30_000, "a session").catch(() => {
    throw error;
  });
};

beforeAll(async () => {
  relay = await startRelay();
  core = await startCore({ relay: outside(relay), devices: [{ name: "Ana", level: "respond" }, { name: "Ben", level: "respond" }] });
  await connect(0);
}, 90_000);
afterAll(async () => {
  for (const d of core?.devices ?? []) d.phone.close();
  await core?.stop();
  await relay?.stop();
});

const makeTask = async (title: string): Promise<string> => {
  const res = await core.api("POST", "/tasks", { title, prompt: "x", agent: "claude-code", workdir: core.dataDir, isolation: "none" });
  expect(res.status).toBeLessThan(300);
  return ((await res.json()) as { id: string }).id;
};

test("the phone reads the board and hears of a new task", async () => {
  const { phone } = core.devices[0]!;
  expect((await phone.request("GET", "/tasks", null, { query: "delta=1" })).status).toBe(200);
  await phone.subscribeGlobal("g1");
  const id = await makeTask("through Cloudflare");
  await until(() => phone.received("global-event").some((m) => (m.event as { kind: string }).kind === "tasks-changed"), 8000, "tasks-changed");
  expect((await phone.request("GET", `/tasks/${id}`)).json<{ title: string }>().title).toBe("through Cloudflare");
}, 60_000);

test("sixty requests in ten bursts each get their own answer", async () => {
  const { phone } = core.devices[0]!;
  const ids = await Promise.all(Array.from({ length: 6 }, (_, i) => makeTask(`task ${i}`)));
  // The pause keeps it under what a phone may ask and the relay passes on in a second.
  for (let round = 0; round < 10; round++) {
    const answers = await Promise.all(ids.map((id) => phone.request("GET", `/tasks/${id}`)));
    expect(answers.map((a) => a.json<{ id: string }>().id)).toEqual(ids);
    await Bun.sleep(300);
  }
  expect(phone.ended).toBe(false);
}, 60_000);

test("the phone gets a new session after the core was killed and started again", async () => {
  await core.restart();
  await connect(0);
  expect((await core.devices[0]!.phone.request("GET", "/interactions/pending")).status).toBe(200);
}, 90_000);

test("a revoked phone is cut off within a second and can't come back; the other one is not touched", async () => {
  await connect(1);
  const [ana, ben] = core.devices;
  expect((await core.api("DELETE", `/remote-access/devices/${ben!.id}`)).status).toBe(200);
  await expect(ben!.phone.request("GET", "/tasks", null, { query: "delta=1" })).rejects.toThrow();
  await expect(connectDevice(core, 1)).rejects.toThrow();
  expect((await ana!.phone.request("GET", "/interactions/pending")).status).toBe(200);
}, 60_000);
