import { relayConformance } from "../../../packages/remote-protocol/src/relay-conformance.ts";
import { startRelay } from "./start.ts";

relayConformance("the relay on Cloudflare", startRelay);
relayConformance("the relay on Cloudflare, for clients that do not name their mailbox", startRelay, { bare: true });
