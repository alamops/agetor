#!/usr/bin/env bun
// Pairs a pretend phone with the REAL key helper (docs/plans/remote-readiness-k1.md, steps 3 and 4), on macOS, Windows or Linux.
//
//   bun scripts/qa/companion-pairing.ts              (build the helper first: bun scripts/build-keyhelper.ts, on a Mac with its profile)
//   bun scripts/qa/companion-pairing.ts --xdotool    (Linux on X11: xdotool is the owner. CI runs it with a throwaway HOME and keyring)
//
// One process holds everything but the helper: the local test relay, Agetor's API and its Companion gateway in app mode, and the headless
// phone. The helper is the one in vendor/keyhelper: its window, a typed code, a level and Touch ID (Windows Hello on Windows, the pairing
// password on Linux) are the owner's part. The phone takes the text of the QR code from the helper's answer, because it has no camera.
// Nothing leaves this computer.
//
// It works on a temporary data folder, deleted at the end, so neither ~/.agetor nor ~/.agetor-dev is touched. The keys are
// the helper's usual ones; the phone paired here is always revoked. It never calls Revoke all, which would unpair every real phone.
//
// Exit codes: 0 every check passed, 1 a check failed, 2 it could not start.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import type { KeyHelper } from "../../src/bun/remote/key-helper-api.ts";

export const PHONE_NAME = "Test phone";
const TASK_TITLE = "Companion pairing test";
const REVOKE_LIMIT_MS = 1000;

export interface PairingCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface PairingCheckDeps {
  helper: KeyHelper;
  /** The six digits the phone shows, to be typed in the helper's window. */
  onCode(code: string): void;
  /** Resolves when the owner wants the phone revoked. */
  beforeRevoke(): Promise<void>;
  onCheck?(check: PairingCheck): void;
}

/** The environment the core needs, set BEFORE anything of it is imported: the API port and the data folder are read on import. */
export async function preparePairingEnv(env: NodeJS.ProcessEnv, dataDir: string): Promise<void> {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  env.AGETOR_API_PORT = String(probe.port);
  await probe.stop(true);
  env.AGETOR_DATA_DIR = dataDir;
  env.NODE_ENV = "test"; // SQLite in this process, and no harness is looked for or started
  delete env.AGETOR_FAKE_KEY_HELPER;
  delete env.AGETOR_REMOTE_PUSH_URL;
}

async function until(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) return false;
    await Bun.sleep(10);
  }
  return true;
}

export async function runPairingCheck(deps: PairingCheckDeps): Promise<PairingCheck[]> {
  const checks: PairingCheck[] = [];
  const check = (name: string, ok: boolean, detail: string): boolean => {
    const c = { name, ok, detail };
    checks.push(c);
    deps.onCheck?.(c);
    return ok;
  };

  const { startApiServer, API_TOKEN } = await import("../../src/bun/server.ts");
  const { preferences } = await import("../../src/bun/db-async.ts");
  const { startRemoteGateway } = await import("../../src/bun/remote/gateway.ts");
  const { setKeyHelperForTests } = await import("../../src/bun/remote/key-helper-api.ts");
  const { startTestRelay } = await import("../../packages/remote-protocol/src/test-relay.ts");
  const { TestPhone } = await import("../../packages/remote-protocol/src/test-client.ts");
  const { mailboxId, mailboxKey, utcDate } = await import("../../packages/remote-protocol/src/derive.ts");
  const { toHex } = await import("../../packages/remote-protocol/src/bytes.ts");

  // Keep what the phone would have scanned, and the helper's own word for a refusal (the phone is only told that pairing failed).
  let qr = "";
  let refusal = "";
  const { helper } = deps;
  const begin = helper.pairBegin.bind(helper);
  const complete = helper.pairComplete.bind(helper);
  helper.pairBegin = async (args) => {
    const r = await begin(args);
    qr = r.qr;
    return r;
  };
  helper.pairComplete = async (args) => {
    try {
      return await complete(args);
    } catch (e) {
      refusal = (e as { code?: string }).code ?? String(e);
      throw e;
    }
  };

  const relay = startTestRelay();
  setKeyHelperForTests(helper);
  await preferences.set("remoteAccess", "on");
  const server = startApiServer({ hostname: "127.0.0.1" });
  const api = (method: string, route: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${server.port}${route}`, {
      method,
      headers: { authorization: `Bearer ${API_TOKEN}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const gateway = await startRemoteGateway({
    mode: "app",
    notificationPolicy: { registerSink: () => () => undefined },
    deps: { relayUrl: () => relay.url, noSchedulers: true, log: () => undefined },
  });
  // A new connection each time, with the same keys, like a phone app that was opened again.
  const pairingPhone = new TestPhone({ relayUrl: relay.url, timeoutMs: 10_000 });
  const keys = { sessionSecret: pairingPhone.sessionSecret, approveSecret: pairingPhone.approveSecret, pushSecret: pairingPhone.pushSecret };
  const phone = new TestPhone({ relayUrl: relay.url, timeoutMs: 10_000, keys });
  let deviceId = "";
  let revoked = false;

  try {
    const made = await api("POST", "/tasks", { title: TASK_TITLE, prompt: TASK_TITLE, workdir: process.env.AGETOR_DATA_DIR, isolation: "none", agent: "claude-code" });
    if (!made.ok) throw new Error(`the sample task could not be made: ${made.status} ${await made.text()}`);

    let paired;
    try {
      await gateway.startPairing!();
      const handle = pairingPhone.pair({ qr, name: PHONE_NAME });
      deps.onCode(await handle.sas);
      paired = await handle.result;
    } catch (e) {
      check("pair", false, refusal || (e as { code?: string }).code || (e instanceof Error ? e.message : String(e)));
      return checks;
    }
    deviceId = paired.deviceId;
    check("pair", true, `paired at the level ${paired.level}`);

    pairingPhone.close();
    await phone.connect(paired);
    const board = await phone.request("GET", "/tasks");
    check("read the board", board.status === 200 && board.text().includes(TASK_TITLE), `status ${board.status}, ${board.text().includes(TASK_TITLE) ? "the sample task is there" : "the sample task is missing"}`);

    await deps.beforeRevoke();
    const mailbox = toHex(mailboxId(mailboxKey(paired.linkSecret, utcDate(Date.now()))));
    const reachable = () => relay.mailboxes().some((m) => m.id === mailbox && m.core);
    if (!check("connected until the revoke", reachable(), "Agetor is in the phone's mailbox")) return checks;
    const t0 = performance.now();
    const res = await api("DELETE", `/remote-access/devices/${deviceId}`); // what Revoke in Settings calls
    revoked = res.ok;
    const gone = await until(() => !reachable(), 5000);
    const ms = Math.round(performance.now() - t0);
    check("revoke ends the session", res.ok && gone && ms <= REVOKE_LIMIT_MS, gone ? `after ${ms} ms (at most ${REVOKE_LIMIT_MS})` : `status ${res.status}, still connected after 5 s`);

    const again = new TestPhone({ relayUrl: relay.url, timeoutMs: 2000, keys });
    const back = await again.connect(paired).then(() => true, () => false);
    again.close();
    check("a revoked phone can't come back", !back, back ? "it connected again" : "refused");
    const known = await helper.revoked();
    check("the helper remembers the revoke", known.includes(deviceId), known.includes(deviceId) ? "the phone is in its revoked list" : "the phone is missing from its revoked list");
    return checks;
  } finally {
    if (deviceId && !revoked) await helper.revoke(deviceId).catch(() => undefined);
    pairingPhone.close();
    phone.close();
    await gateway.stop();
    await server.stop(true);
    relay.stop();
    setKeyHelperForTests(null); // closes the helper
  }
}

/** Not `prompt()`: that blocks this thread, and with it the relay and the phone's connection. */
async function pressEnter(): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  await rl.question("\nPress Enter to revoke the phone, as Settings would. ");
  rl.close();
}

const CONFIRM: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "press Add phone and use Touch ID",
  win32: "press Add phone and use Windows Hello",
  linux: "type your pairing password (choose one with the first phone) and press Add phone",
};

/** Types what the owner would, in the pairing window. Never blocks: the relay and the phone run on this thread too. */
async function typeWithXdotool(code: string): Promise<void> {
  const password = "correct-horse-battery"; // no space: with one password field the second time lands on Cancel, which a space would press
  const xdotool = async (...args: string[]): Promise<string> => {
    const p = Bun.spawn(["xdotool", ...args], { stdout: "pipe", stderr: "pipe", timeout: 10_000 });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    if ((await p.exited) !== 0) throw new Error(`xdotool ${args[0]} failed: ${err || p.signalCode}`);
    return out.trim();
  };
  await Bun.sleep(1000); // the form comes a moment after the code
  const window = (await xdotool("search", "--onlyvisible", "--name", "^Pair a Phone$")).split("\n")[0]!;
  await xdotool("windowfocus", window); // so that nothing is typed anywhere else
  await xdotool("type", code);
  await xdotool("key", "Tab", "Tab");
  await xdotool("type", password);
  await xdotool("key", "Tab");
  await xdotool("type", password);
  await xdotool("key", "shift+Tab", "Return");
}

async function main(): Promise<number> {
  const xdotool = process.argv.includes("--xdotool");
  const confirm = CONFIRM[process.platform];
  if (!confirm) {
    console.error("This check needs macOS, Windows or Linux.");
    return 2;
  }
  const { keyHelperRelPath } = await import("../../src/bun/remote/key-helper.ts");
  const exe = path.resolve(import.meta.dir, "../../vendor/keyhelper", keyHelperRelPath());
  if (!existsSync(exe)) {
    console.error("The key helper is not built. Run: bun scripts/build-keyhelper.ts");
    return 2;
  }
  const self = spawnSync(exe, ["selftest"], { encoding: "utf8" });
  if (self.status !== 0) {
    console.error(`The key test does not pass, so pairing can't work:\n${self.stdout}${self.stderr}${self.signal ? `ended by ${self.signal}` : ""}`);
    return 2;
  }

  const dataDir = mkdtempSync(path.join(tmpdir(), "agetor-companion-"));
  await preparePairingEnv(process.env, dataDir);
  try {
    const { createRealKeyHelper } = await import("../../src/bun/remote/key-helper.ts");
    console.log("Opening the pairing window. You have two minutes.\n");
    const checks = await runPairingCheck({
      helper: createRealKeyHelper(),
      onCode: (code) => {
        if (xdotool) return void typeWithXdotool(code).catch((e) => console.error(e));
        console.log(`The pretend phone shows this code:  ${code}\n\nIn the window: type it, leave the level on Respond, ${confirm}.\n`);
      },
      beforeRevoke: xdotool ? async () => undefined : pressEnter,
      onCheck: (c) => console.log(`${c.ok ? "ok    " : "FAILED"}  ${c.name}: ${c.detail}`),
    });
    const passed = checks.every((c) => c.ok);
    console.log(passed ? "\npairing test ok" : "\npairing test FAILED");
    return passed ? 0 : 1;
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const code = await main().catch((e) => {
    console.error(e);
    return 2;
  });
  process.exit(code);
}
