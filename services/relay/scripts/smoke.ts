/**
 * `bun services/relay/scripts/smoke.ts <relay address> [mailboxes]`: passes a frame each way through that many new mailboxes of a deployed
 * relay, and fails when one does not arrive. Each mailbox opens two connections, and an address may open 30 in a minute.
 */
import { randomBytes } from "../../../packages/remote-protocol/src/bytes.ts";
import { mailboxId } from "../../../packages/remote-protocol/src/derive.ts";
import { RelayClient, tag } from "../../../packages/remote-protocol/src/relay-conformance.ts";

const [url, count = "1"] = process.argv.slice(2);
if (!url) throw new Error("which relay?");

const text = (s: string) => new TextEncoder().encode(s);
for (let i = 0; i < Number(count); i++) {
  const key = randomBytes(32);
  const mailbox = mailboxId(key);
  const mac = await RelayClient.join(url, "core", [key]);
  const phone = await RelayClient.join(url, "device", [key]);
  phone.send({ type: "send", mailbox, tag: tag(1), payload: text("to the Mac") });
  mac.send({ type: "send", mailbox, tag: tag(1), payload: text("to the phone") });
  for (const [client, expected] of [[mac, "to the Mac"], [phone, "to the phone"]] as const) {
    await client.until(() => client.of("deliver").length === 1, 10_000);
    const { payload, seq } = client.of("deliver")[0]!;
    if (new TextDecoder().decode(payload) !== expected) throw new Error("a frame arrived changed");
    client.send({ type: "ack", mailbox, seq });
  }
  mac.close();
  phone.close();
}
console.log(`${count} mailboxes: every frame arrived`);
process.exit(0);
