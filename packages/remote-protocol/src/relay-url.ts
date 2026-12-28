/**
 * The address a client opens for the relay (docs/specs/remote-relay-contract.md §1, "Address"): the relay's own address, then `/v1/` and
 * the id of the first mailbox of its `hello`, in hex.
 *
 * The id is a hint for the relay, which may use it to put both sides of a mailbox in the same place. It is not proof of anything: only
 * the key inside the `hello` joins a mailbox, a relay may ignore the path, and one that reads it must still accept the bare address.
 */
import { toHex } from "./bytes.ts";
import { MAILBOX_ID_BYTES } from "./constants.ts";

export function relaySocketUrl(relay: string, firstMailbox: Uint8Array): string {
  if (firstMailbox.length !== MAILBOX_ID_BYTES) throw new RangeError(`a mailbox id is ${MAILBOX_ID_BYTES} bytes`);
  return `${relay.replace(/\/+$/, "")}/v1/${toHex(firstMailbox)}`;
}
