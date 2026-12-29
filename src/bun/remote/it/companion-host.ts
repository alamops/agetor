/**
 * A real core for the tests of the phone app (docs/architecture/companion-ios.md, "Tests"): the headless core of `harness.ts` with its
 * local relay, and beside it a gateway in app mode for pairing, whose native window the fake key helper plays. It runs a command with
 * `AGETOR_TEST_CORE` set to its own address, and ends with it:
 *
 *   bun src/bun/remote/it/companion-host.ts swift test --package-path apps/ios/Packages --filter AgetorSessionTests.CoreTests
 *
 * `GET /` says how to reach the core and gives the keys of two paired phones; the rest does what a person at the Mac would.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startTestRelay } from "@agetor/remote-protocol/test-relay";
import { toHex } from "@agetor/remote-protocol/bytes";
import type { RemoteLevel } from "@agetor/remote-protocol/levels";
import { coreSpawn } from "../../core-spawn.ts";
import { coreOnRelay, startCore, until } from "./harness.ts";

const command = process.argv.slice(2);
if (command.length === 0) throw new Error("which command to run?");

const scratch = mkdtempSync(path.join(tmpdir(), "agt-companion-"));
process.env.NODE_ENV = "test";
process.env.AGETOR_DATA_DIR = path.join(scratch, "pairing");
mkdirSync(process.env.AGETOR_DATA_DIR);

// Vercel's fx is told apart from another program of that name by this word in its help (`checkHarness`).
const fx = path.join(scratch, "fx");
writeFileSync(fx, "#!/bin/sh\ncase \"$1\" in\n  --help) echo 'fx, a coding agent' ;;\n  --version) echo 'fx 1.0.0' ;;\n  *) exit 1 ;;\nesac\n");
chmodSync(fx, 0o755);

const core = await startCore({
  devices: [{ name: "Operator", level: "operate" }, { name: "Responder", level: "respond" }, { name: "Owner", level: "configure" }],
  env: { AGETOR_FX_DRIVER: "fake", AGETOR_FX_BIN: fx },
});
await until(() => coreOnRelay(core.relay), 15_000, "the core on the relay");
// What the pictures of the app show, in place of the name of the machine that takes them.
const name = "Studio Mac";
const named = await fetch(`http://127.0.0.1:${core.port}/preferences/remoteMacName`, {
  method: "PUT", headers: { authorization: `Bearer ${core.token}`, "content-type": "application/json" }, body: JSON.stringify({ value: name }),
});
if (!named.ok) throw new Error(`the core didn't take its name: ${named.status}`);

// ── pairing ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

const { startRemoteGateway } = await import("../gateway.ts");
const { FakeKeyHelper, fakeKeyHelperControl } = await import("../key-helper-fake.ts");
const { setKeyHelperForTests } = await import("../key-helper-api.ts");
const { setServedRoutes } = await import("../../route-table.ts");
const { preferences } = await import("../../db-async.ts");
const pairingRelay = startTestRelay();
let qr = "";
const helper = new FakeKeyHelper();
const pairBegin = helper.pairBegin.bind(helper);
// What the window would draw.
helper.pairBegin = async (args) => {
  const begun = await pairBegin(args);
  qr = begun.qr;
  return begun;
};
setServedRoutes({ "/tasks": { GET: () => Response.json({ tasks: [] }) } });
setKeyHelperForTests(helper);
await preferences.set("remoteAccess", "on");
await preferences.set("remoteMacName", name);
const gateway = await startRemoteGateway({
  mode: "app",
  notificationPolicy: { registerSink: () => () => undefined },
  deps: { relayUrl: () => pairingRelay.url, linkOptions: { backoff: { baseMs: 20, maxMs: 100 } }, gatePollMs: 50, noSchedulers: true, log: () => undefined },
});

// ── what a test may ask for ──────────────────────────────────────────────────────────────────────────────────────────────

/** The tests skip themselves when they are not told where the core is, and that must not look like a success. */
let wasAsked = false;
const control = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  routes: {
    "/": () => {
      wasAsked = true;
      return Response.json({
        relay: core.relay.url, api: `http://127.0.0.1:${core.port}`, token: core.token, workdir: core.dataDir, corePub: toHex(core.corePub),
        devices: core.devices.map((d) => ({
          id: d.id, level: d.level, linkSecret: toHex(d.linkSecret), sessionSecret: toHex(d.phone.sessionSecret), approveSecret: toHex(d.phone.approveSecret),
        })),
      });
    },
    /** Open the pairing window; answers with what its QR code holds. */
    "/pair": {
      POST: async () => {
        qr = "";
        fakeKeyHelperControl.reset();
        await gateway.startPairing!();
        await until(() => qr !== "", 5000, "the pairing window");
        return Response.json({ qr });
      },
    },
    /** Type a code in it and choose a level. */
    "/type": {
      POST: async (req) => {
        const { code, level } = (await req.json()) as { code: string; level: RemoteLevel };
        fakeKeyHelperControl.chooseLevel(level);
        fakeKeyHelperControl.enterCode(code);
        return Response.json({});
      },
    },
    /** Cut every connection to the relay, as a restart of it would. */
    "/drop": {
      POST: () => {
        core.relay.dropConnections();
        return Response.json({});
      },
    },
    /** `kill -9` the core and start it again. */
    "/restart": {
      POST: async () => {
        await core.restart();
        return Response.json({});
      },
    },
  },
});

const address = `http://127.0.0.1:${control.port}`;
// `xcodebuild` hands a variable on to the tests that it runs in a simulator when its name starts like the second one.
const env = { ...process.env, NODE_ENV: undefined, AGETOR_TEST_CORE: address, TEST_RUNNER_AGETOR_TEST_CORE: address };
const child = coreSpawn(command, { stdio: ["inherit", "inherit", "inherit"], env });
const code = await child.exited;
await control.stop(true);
await gateway.stop();
pairingRelay.stop();
await core.stop();
rmSync(scratch, { recursive: true, force: true });
if (code === 0 && !wasAsked) console.error("companion-host: no test asked for the core");
process.exit(code === 0 && !wasAsked ? 1 : code);
