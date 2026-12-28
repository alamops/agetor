/** A real headless Agetor core and the headless phone, with the gateway as it runs on Cloudflare between them. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { fromBase64, fromHex } from "../../../packages/remote-protocol/src/bytes.ts";
import type { PushTokenFields } from "../../../packages/remote-protocol/src/push-gateway.ts";
import { openPush } from "../../../packages/remote-protocol/src/push-payload.ts";
import { connectDevice, startCore, until, type CoreHandle } from "../../../src/bun/remote/it/harness.ts";
import { startGateway, type LocalGateway } from "./start.ts";

/** `FAKE_CLAUDE_ASK_PROMPT_MARKER` of src/bun/agents.ts, which would open a database here: the stand-in for Claude asks a question. */
const ASK = "__agetor_fake_claude_ask__";

let gateway: LocalGateway;
let core: CoreHandle;
const token = (n: number): PushTokenFields => ({ platform: "ios", environment: "production", token: String(n).repeat(64) });
const to = (n: number) => gateway.pushes.filter((p) => p.path.endsWith(token(n).token));
const registrations = async () => (await gateway.sql<{ n: number }>("SELECT count(*) AS n FROM registrations"))[0]!.n;

/** What the app does after pairing. */
async function registerPhone(i: number, n: number): Promise<void> {
  const res = await fetch(`${gateway.url}/v1/register`, { method: "POST", body: JSON.stringify(token(n)) });
  const { push_ref, send_key } = (await res.json()) as { push_ref: string; send_key: string };
  await core.devices[i]!.phone.registerPush(push_ref, fromHex(send_key));
}

async function startTask(title: string): Promise<string> {
  const res = await core.api("POST", "/tasks", { title, prompt: ASK, agent: "claude-code", workdir: core.dataDir, isolation: "none" });
  const { id } = (await res.json()) as { id: string };
  expect((await core.api("POST", `/tasks/${id}/start`, {})).status).toBeLessThan(300);
  return id;
}

beforeAll(async () => {
  gateway = await startGateway();
  core = await startCore({ devices: [{ name: "Ana", level: "respond" }, { name: "Ben", level: "respond" }], env: { AGETOR_REMOTE_PUSH_URL: gateway.url } });
  for (const i of [0, 1]) {
    await until(() => connectDevice(core, i).then(() => true, () => false), 30_000, "a session");
    await registerPhone(i, i + 1);
  }
}, 90_000);
afterAll(async () => {
  for (const d of core?.devices ?? []) d.phone.close();
  await core?.stop();
  await gateway?.stop();
});

test("a question from an agent reaches both phones, and only a phone can read it", async () => {
  const id = await startTask("Choose a color");
  await until(() => to(1).length > 0 && to(2).length > 0, 20_000, "a push to each phone");
  for (const i of [0, 1]) {
    const { body } = to(i + 1)[0]!;
    expect(body.aps.alert).toEqual({ title: "A task needs you" });
    expect(JSON.stringify(body)).not.toContain("Choose a color");
    const opened = openPush(fromBase64(body.sealed), core.devices[i]!.phone.pushSecret);
    expect(opened).toMatchObject({ taskId: id, kind: "waiting" });
    expect(opened.subtitle).toContain("Choose a color");
  }
}, 40_000);

test("revoking a phone on the Mac deletes its registration, and the other phone hears of it", async () => {
  expect(await registrations()).toBe(2);
  gateway.pushes.length = 0;
  expect((await core.api("DELETE", `/remote-access/devices/${core.devices[1]!.id}`)).status).toBe(200);
  await until(async () => (await registrations()) === 1 && to(1).length > 0, 10_000, "the registration to go and the alert to come");
  expect(to(1)[0]!.body.aps.alert).toEqual({ title: "Your paired devices changed" });
  expect(to(2)).toHaveLength(0);
}, 20_000);

test("after Apple calls a token dead, the Mac sends nothing until the phone registers again", async () => {
  gateway.pushes.length = 0;
  gateway.answers.push({ status: 410, reason: "Unregistered" });
  await startTask("First");
  const pushRegistered = async () => {
    const { devices } = (await (await core.api("GET", "/remote-access/devices")).json()) as { devices: Array<{ id: string; pushRegistered: boolean }> };
    return devices.find((d) => d.id === core.devices[0]!.id)!.pushRegistered;
  };
  await until(async () => !(await pushRegistered()), 20_000, "the Mac to hear of it");
  expect(await registrations()).toBe(0);
  await startTask("Second");
  await Bun.sleep(3000);
  expect(gateway.pushes).toHaveLength(1);
  await registerPhone(0, 3);
  await startTask("Third");
  await until(() => to(3).length > 0, 20_000, "a push to the new token");
}, 60_000);
