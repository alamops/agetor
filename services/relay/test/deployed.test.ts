/** The contract against a deployed relay: `AGETOR_RELAY_URL=wss://… bun test test/deployed.test.ts`. It opens nearly as many connections as production allows an address in a minute, so it is for staging. */
import { test } from "bun:test";
import { relayConformance } from "../../../packages/remote-protocol/src/relay-conformance.ts";

const url = process.env.AGETOR_RELAY_URL;
if (url) relayConformance(`the relay at ${url}`, async () => ({ url, stop: () => undefined }));
else test.skip("needs AGETOR_RELAY_URL", () => undefined);
