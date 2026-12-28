import CryptoKit
import Foundation
import Testing

@testable import AgetorCrypto

@Suite struct PrimitiveTests {
    @Test func derivations() throws {
        let v = try Vectors.load("agetor-derive")
        let link = try v.hex("linkSecret")
        for item in try v.list("mailbox") {
            let key = try Derive.mailboxKey(linkSecret: link, utcDate: item.text("date"))
            #expect(key.hex == (try item.text("key")))
            #expect(Derive.mailboxId(key: key).hex == (try item.text("id")))
        }
        let pairing = try Derive.pairingMailboxKey(pairingSecret: v.hex("pairingSecret"))
        #expect(pairing.hex == (try v.at("pairingMailbox").text("key")))
        #expect(Derive.mailboxId(key: pairing).hex == (try v.at("pairingMailbox").text("id")))
        #expect(Derive.pairingCode(handshakeHash: try v.hex("handshakeHash")) == (try v.text("sas")))
        for item in try v.list("sasCases") {
            #expect(Derive.pairingCode(handshakeHash: try item.hex("handshakeHash")) == (try item.text("code")))
        }
        #expect(Derive.coreId(corePublicKey: try v.hex("corePub")).hex == (try v.text("coreId")))
        let collapse = try v.at("collapse")
        #expect(Derive.collapseId(linkSecret: link, taskId: try collapse.text("taskId")).hex == (try collapse.text("id")))
        let push = try v.at("pushMac")
        #expect(Derive.pushRequestMAC(sendKey: try push.hex("sendKey"), canonicalRequest: try push.hex("request")).hex == (try push.text("mac")))
    }

    @Test(arguments: [
        (0.0, "1970-01-01"), (1_795_564_799.999, "2026-11-24"), (1_795_564_800, "2026-11-25"), (1_798_761_599, "2026-12-31"), (1_798_761_600, "2027-01-01"),
        (1_835_395_200, "2028-02-29"), (-1, "1969-12-31"), (951_782_400, "2000-02-29"),
    ])
    func utcDates(seconds: Double, expected: String) {
        #expect(Derive.utcDate(Date(timeIntervalSince1970: seconds)) == expected)
    }

    @Test func mailboxKeysCoverMidnight() {
        let link = Bytes(repeating: 7, count: 32)
        let justAfter = Date(timeIntervalSince1970: 1_795_564_801)
        let justBefore = Date(timeIntervalSince1970: 1_795_564_799)
        #expect(Derive.mailboxKeys(linkSecret: link, now: justAfter)[1] == Derive.mailboxKeys(linkSecret: link, now: justBefore)[0])
    }

    @Test func signatures() throws {
        let v = try Vectors.load("agetor-es256")
        for item in try v.list("cases") {
            for signature in try item.list("valid") {
                let raw = try Bytes(hex: signature.stringValue ?? "")
                #expect(ES256.verify(publicKey: try item.hex("pub"), message: try item.hex("msg"), signature: raw))
            }
        }
        for item in try v.list("invalid") {
            let name = try item.text("name")
            #expect(!ES256.verify(publicKey: try item.hex("pub"), message: try item.hex("msg"), signature: try item.hex("sig")), "\(name)")
        }
    }

    @Test func decisionsVerifyOverTheirCanonicalBytes() throws {
        let v = try Vectors.load("agetor-decision")
        for name in ["decision", "unlock"] {
            let item = try v.at(name)
            let bytes = try item.at("payload").canonicalBytes()
            #expect(bytes.hex == (try item.text("canonical")))
            #expect(ES256.verify(publicKey: try v.hex("approvePublic"), message: bytes, signature: try item.hex("sig")))
        }
        // What this app signs, it signs over the same bytes with the same kind of signature.
        let key = try P256.Signing.PrivateKey(rawRepresentation: v.hex("approveSecret"))
        let bytes = try v.at("decision").at("payload").canonicalBytes()
        let signature = Bytes(try key.signature(for: bytes).rawRepresentation)
        #expect(ES256.verify(publicKey: Bytes(key.publicKey.x963Representation), message: bytes, signature: signature))
        #expect(Bytes(key.publicKey.x963Representation).hex == (try v.text("approvePublic")))
    }

    @Test func padding() throws {
        for item in try Vectors.load("agetor-padding").list("cases") {
            let payload = Bytes(repeating: 0x61, count: try item.int("payloadLength"))
            let padded = try Padding.pad(payload)
            #expect(padded.count == (try item.int("paddedLength")))
            #expect(try Padding.unpad(padded) == payload)
        }
        for payload: Bytes in [[], [0x80], [0, 0, 0], [0x80, 0, 0x80]] { #expect(try Padding.unpad(Padding.pad(payload)) == payload) }
        #expect(throws: PaddingError.self) { try Padding.pad(Bytes(repeating: 0, count: 65519)) }
        #expect(throws: PaddingError.self) { try Padding.unpad(Bytes(repeating: 0, count: 256)) }
        #expect(throws: PaddingError.self) { try Padding.unpad(Bytes(repeating: 1, count: 256)) }
        #expect(throws: PaddingError.self) { try Padding.unpad(Bytes(repeating: 1, count: 300)) }
    }

    @Test func pushes() throws {
        let v = try Vectors.load("agetor-push")
        let secret = try v.hex("pushSecret")
        for item in try v.list("cases") {
            let sealed = try item.hex("sealed")
            let push = try PushPayload(opening: sealed, pushSecret: secret)
            let expected = try item.at("payload")
            #expect(push.taskId == (try expected.text("taskId")))
            #expect(push.kind == (try expected.text("kind")))
            #expect(push.subtitle == expected["subtitle"]?.stringValue)
            #expect(push.sentAt == expected["ts"]?.intValue)
            // A title that does not fit is cut by the sender, never by this side.
            #expect(try expected.text("title").hasPrefix(push.title))
            #expect(throws: PushError.self) { try PushPayload(opening: sealed, pushSecret: Bytes(repeating: 9, count: 32)) }
            var flipped = sealed
            flipped[40] ^= 1
            #expect(throws: PushError.self) { try PushPayload(opening: flipped, pushSecret: secret) }
        }
        #expect(throws: PushError.self) { try PushPayload(opening: [1, 2, 3], pushSecret: secret) }
    }

    /// The suite itself, against RFC 9180's own vectors.
    @Test func hpkeMatchesTheRFC() throws {
        let v = try Vectors.load("rfc9180-base-x25519-chacha")
        var recipient = try HPKE.Recipient(
            privateKey: Curve25519.KeyAgreement.PrivateKey(rawRepresentation: v.hex("skRm")), ciphersuite: .Curve25519_SHA256_ChachaPoly, info: Data(v.hex("info")),
            encapsulatedKey: Data(v.hex("enc")))
        for item in try v.list("encryptions").prefix(1) {
            let plaintext = try recipient.open(Data(item.hex("ct")), authenticating: Data(item.hex("aad")))
            #expect(Bytes(plaintext).hex == (try item.text("pt")))
        }
    }

    @Test func encodings() throws {
        #expect(throws: EncodingError.self) { try Bytes(hex: "AB") }
        #expect(throws: EncodingError.self) { try Bytes(hex: "abc") }
        #expect(throws: EncodingError.self) { try Bytes(base64: "ab c") }
        #expect(throws: EncodingError.self) { try Bytes(base64: "abc") }
        for text in ["====", "QQ=Q", "QQQQ====", "9C=g=", "Q===", "QQ==\n", "-_-_"] { #expect(throws: EncodingError.self, "\(text)") { try Bytes(base64: text) } }
        #expect(try Bytes(base64: "") == [])
        #expect(try Bytes(base64: "QQ==") == [0x41])
        #expect(throws: EncodingError.self) { try Bytes(base64url: "ab=") }
        #expect(throws: EncodingError.self) { try Bytes(base64url: "a") }
        for count in 0..<10 {
            let bytes = Bytes.random(count)
            #expect(try Bytes(base64url: bytes.base64url) == bytes)
            #expect(try Bytes(hex: bytes.hex) == bytes)
        }
        #expect(Bytes([1, 2]).constantTimeEquals([1, 2]))
        #expect(!Bytes([1, 2]).constantTimeEquals([1, 3]))
        #expect(!Bytes([1, 2]).constantTimeEquals([1]))
    }
}
