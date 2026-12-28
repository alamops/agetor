/**
 * A mailbox in the object's own storage. Rows exist only while someone is connected or a frame waits:
 *
 *   frame:<role>:<seq>   a waiting frame: session tag, ciphertext, when it came
 *   member:<role>        which connection has the place, by a random name
 *   volume               bytes passed on, once a mailbox has seen more than 64 MB
 */
import type { RelayRole } from "../../../../packages/remote-protocol/src/relay-frames.ts";
import type { HeldFrame, MailboxStore, Member } from "../mailbox/mailbox.ts";

type StoredFrame = Pick<HeldFrame, "tag" | "payload" | "at">;

const framePrefix = (role: RelayRole) => `frame:${role}:`;
/** Sixteen hex digits, so the order of the keys is the order of the numbers. */
const frameKey = (role: RelayRole, seq: bigint) => framePrefix(role) + seq.toString(16).padStart(16, "0");

export function mailboxStore(kv: SyncKvStorage, isConnected: (conn: string) => boolean): MailboxStore {
  return {
    loadFrames(role) {
      const prefix = framePrefix(role);
      return [...kv.list<StoredFrame>({ prefix })].map(([key, f]) => ({ ...f, seq: BigInt(`0x${key.slice(prefix.length)}`) }));
    },
    putFrame: (role, { seq, tag, payload, at }) => kv.put<StoredFrame>(frameKey(role, seq), { tag, payload, at }),
    deleteFrame: (role, seq) => void kv.delete(frameKey(role, seq)),
    loadMember(role) {
      const member = kv.get<Member>(`member:${role}`);
      // A connection of this object that did not survive a restart left its row behind.
      return !member || (member.home === null && !isConnected(member.conn)) ? null : member;
    },
    saveMember(role, member) {
      if (member) kv.put<Member>(`member:${role}`, member);
      else kv.delete(`member:${role}`);
    },
    loadVolume: () => kv.get<number>("volume") ?? 0,
    saveVolume: (bytes) => kv.put("volume", bytes),
  };
}
