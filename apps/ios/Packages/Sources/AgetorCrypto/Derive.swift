import CryptoKit
import Foundation

/// Key and id derivations. Each has a vector in `packages/remote-protocol/vectors/agetor-derive.json`.
public enum Derive {
    private static func hkdf(_ secret: Bytes, info: Bytes) -> Bytes {
        HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: secret), info: info, outputByteCount: 32).bytes
    }

    /// `YYYY-MM-DD` in UTC.
    public static func utcDate(_ date: Date) -> String {
        let days = Int((date.timeIntervalSince1970 / 86400).rounded(.down))
        // Civil date from a day count (proleptic Gregorian), with no calendar or locale involved.
        let z = days + 719_468
        let era = (z >= 0 ? z : z - 146_096) / 146_097
        let dayOfEra = z - era * 146_097
        let yearOfEra = (dayOfEra - dayOfEra / 1460 + dayOfEra / 36524 - dayOfEra / 146_096) / 365
        let dayOfYear = dayOfEra - (365 * yearOfEra + yearOfEra / 4 - yearOfEra / 100)
        let shifted = (5 * dayOfYear + 2) / 153
        let day = dayOfYear - (153 * shifted + 2) / 5 + 1
        let month = shifted < 10 ? shifted + 3 : shifted - 9
        let year = yearOfEra + era * 400 + (month <= 2 ? 1 : 0)
        func pad(_ n: Int, _ width: Int) -> String {
            let s = String(n)
            return String(repeating: "0", count: max(0, width - s.count)) + s
        }
        return "\(pad(year, 4))-\(pad(month, 2))-\(pad(day, 2))"
    }

    /// The day's mailbox key for this device.
    public static func mailboxKey(linkSecret: Bytes, utcDate: String) -> Bytes {
        hkdf(linkSecret, info: Bytes((ProtocolConstants.infoMailbox + utcDate).utf8))
    }

    /// Today's key first, then yesterday's, which covers midnight UTC.
    public static func mailboxKeys(linkSecret: Bytes, now: Date) -> [Bytes] {
        [now, now.addingTimeInterval(-86400)].map { mailboxKey(linkSecret: linkSecret, utcDate: utcDate($0)) }
    }

    public static func pairingMailboxKey(pairingSecret: Bytes) -> Bytes {
        hkdf(pairingSecret, info: Bytes(ProtocolConstants.infoPairing.utf8))
    }

    /// The relay only ever keeps this id, never the key.
    public static func mailboxId(key: Bytes) -> Bytes {
        Bytes(SHA256.hash(data: key).prefix(ProtocolConstants.mailboxIdBytes))
    }

    /// The six digits both sides show at the end of the pairing handshake.
    public static func pairingCode(handshakeHash: Bytes) -> String {
        let okm = hkdf(handshakeHash, info: Bytes(ProtocolConstants.infoPairingCode.utf8))
        let number = okm.prefix(4).reduce(UInt32(0)) { $0 << 8 | UInt32($1) } % 1_000_000
        let text = String(number)
        return String(repeating: "0", count: 6 - text.count) + text
    }

    public static func coreId(corePublicKey: Bytes) -> Bytes { Bytes(SHA256.hash(data: corePublicKey)) }

    public static func prologue(corePublicKey: Bytes, prefix: String = ProtocolConstants.prologuePrefix) -> Bytes {
        Bytes(prefix.utf8) + coreId(corePublicKey: corePublicKey)
    }

    /// The opaque per-task id a push carries, so that this app can clear a task's notification.
    public static func collapseId(linkSecret: Bytes, taskId: String) -> Bytes {
        Bytes(HMAC<SHA256>.authenticationCode(for: Bytes(taskId.utf8), using: SymmetricKey(data: linkSecret)))
    }

    /// The MAC of a request to the push gateway, over its canonical bytes.
    public static func pushRequestMAC(sendKey: Bytes, canonicalRequest: Bytes) -> Bytes {
        Bytes(HMAC<SHA256>.authenticationCode(for: canonicalRequest, using: SymmetricKey(data: sendKey)))
    }

    /// `sha256:<hex>`: how a signed decision names the content it covers.
    public static func contentHash(_ bytes: Bytes) -> String { "sha256:" + Bytes(SHA256.hash(data: bytes)).hex }
}

extension SymmetricKey {
    var bytes: Bytes { withUnsafeBytes { Bytes($0) } }
}
