import CryptoKit
import Foundation

public struct PushError: Error, Equatable {
    public let reason: String
}

/// What a sealed push says once the phone opened it. Apple and the gateway only ever see its constant size.
public struct PushPayload: Sendable, Equatable {
    public let taskId: String
    public let kind: String
    public let title: String
    public let subtitle: String?
    /// Milliseconds since 1970, by the Mac's clock.
    public let sentAt: Int64

    /// HPKE base mode (X25519, HKDF-SHA256, ChaCha20-Poly1305), info `agetor-push/1`, then the padding and the strict JSON.
    public init(opening sealed: Bytes, pushSecret: Bytes) throws {
        guard sealed.count == ProtocolConstants.sealedPushBytes else { throw PushError(reason: "bad size") }
        let padded: Bytes
        do {
            var recipient = try HPKE.Recipient(
                privateKey: Curve25519.KeyAgreement.PrivateKey(rawRepresentation: pushSecret),
                ciphersuite: .Curve25519_SHA256_ChachaPoly, info: Data(ProtocolConstants.infoPush.utf8),
                encapsulatedKey: Data(sealed[..<32]))
            padded = Bytes(try recipient.open(Data(sealed[32...])))
        } catch {
            throw PushError(reason: "decryption failed")
        }
        guard let json = try? Padding.strip(padded), let object = (try? JSONValue(strict: json))?.objectValue else {
            throw PushError(reason: "bad payload")
        }
        guard object.count == 6, object["v"] == 1, let taskId = object["taskId"]?.stringValue, let kind = object["kind"]?.stringValue,
            let title = object["title"]?.stringValue, let subtitle = object["subtitle"], let ts = object["ts"]?.intValue,
            subtitle.isNull || subtitle.stringValue != nil
        else { throw PushError(reason: "bad payload fields") }
        self.taskId = taskId
        self.kind = kind
        self.title = title
        self.subtitle = subtitle.stringValue
        sentAt = ts
    }
}
