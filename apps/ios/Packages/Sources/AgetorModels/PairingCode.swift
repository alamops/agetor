import AgetorCrypto

/// What the QR code on the Mac holds: base64url of canonical JSON with exactly these fields
/// (`packages/remote-protocol/src/qr.ts`, `vectors/agetor-qr.json`).
public struct PairingInvitation: Sendable, Equatable {
    public static let maximumCharacters = 1024

    public var corePublicKey: Bytes
    public var relayURL: String
    public var mailbox: Bytes
    public var pairingSecret: Bytes
    /// When the Mac's window closes, in milliseconds.
    public var expiresAt: Int64

    public init(scanned text: String) throws {
        guard !text.isEmpty, text.utf16.count <= Self.maximumCharacters else { throw ParseError("bad QR size") }
        guard let bytes = try? Bytes(base64url: text), let json = try? JSONValue(strict: bytes) else { throw ParseError("bad QR encoding") }
        let object = try StrictObject(json, fields: ["fmt", "corePub", "relayUrl", "mailbox", "pairingSecret", "expiresAt"], at: "qr")
        _ = try Strict.literal(try object.required("fmt"), Int64(1), at: "qr.fmt")
        corePublicKey = try Strict.hex(try object.required("corePub"), bytes: 32, at: "qr.corePub")
        relayURL = try Strict.string(try object.required("relayUrl"), 8...512, .relay, at: "qr.relayUrl")
        mailbox = try Strict.hex(try object.required("mailbox"), bytes: ProtocolConstants.mailboxIdBytes, at: "qr.mailbox")
        pairingSecret = try Strict.hex(try object.required("pairingSecret"), bytes: 32, at: "qr.pairingSecret")
        expiresAt = try Strict.integer(try object.required("expiresAt"), 0...253_402_300_799_999, at: "qr.expiresAt")
    }
}
