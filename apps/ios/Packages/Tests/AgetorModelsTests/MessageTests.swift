import AgetorCrypto
import Foundation
import Testing

@testable import AgetorModels

/// The vectors that the Mac's own parser passes, read from the repository.
private func vectors(_ name: String, file: String = #filePath) throws -> JSONValue {
    var url = URL(filePath: file)
    for _ in 0..<6 { url.deleteLastPathComponent() }
    url.append(path: "packages/remote-protocol/vectors/\(name).json")
    return try JSONValue(content: String(contentsOf: url, encoding: .utf8))
}

private let messageTypes: [any ProtocolMessage.Type] = [
    BindingMessage.self, PairingRequestMessage.self, RequestMessage.self, SubscribeTaskMessage.self, SubscribeGlobalMessage.self,
    UnsubscribeMessage.self, RekeyMessage.self, ChallengeMessage.self, UnlockMessage.self, PushRegisterMessage.self, RevokeSelfMessage.self,
    PairingResultMessage.self, HelloMessage.self, ResponseMessage.self, TaskMetaMessage.self, TaskEventMessage.self, GlobalEventMessage.self,
    SnapshotRequiredMessage.self, ChallengeIssuedMessage.self, UnlockOkMessage.self, OkMessage.self, ErrorMessage.self,
    LiveOpenMessage.self, LiveShowMessage.self, LiveDrawnMessage.self, LiveActMessage.self, LiveCloseMessage.self, LiveStateMessage.self,
    LiveDevicesMessage.self, LiveNoteMessage.self, LivePictureMessage.self, LiveOverMessage.self,
    TerminalOpenMessage.self, TerminalShowMessage.self, TerminalDrawnMessage.self, TerminalActMessage.self, TerminalCloseMessage.self,
    TerminalStateMessage.self, TerminalScreenMessage.self, TerminalNoteMessage.self, TerminalOverMessage.self,
]

@Suite struct MessageTests {
    private func type(_ name: String) throws -> any ProtocolMessage.Type {
        try #require(messageTypes.first { $0.type.rawValue == name }, "\(name)")
    }

    @Test func everyMessageTypeIsTested() {
        #expect(Set(messageTypes.map { $0.type }) == Set(MessageType.allCases))
    }

    @Test func validMessagesReadAndWriteBackTheSameBytes() throws {
        let messages = try #require(try vectors("agetor-messages")["messages"]?.objectValue)
        #expect(messages.count == MessageType.allCases.count)
        for entry in messages.entries {
            let type = try type(entry.key)
            let value = try #require(entry.value["value"])
            let bytes = try type.init(strict: value, at: entry.key).encoded()
            if entry.value["direction"]?.stringValue == "core" {
                // An optional field that is null is left out when written back. The app only reads these.
                #expect(try type.init(strict: JSONValue(strict: bytes), at: entry.key).encoded() == bytes, "\(entry.key)")
            } else {
                #expect(try bytes == value.canonicalBytes(), "\(entry.key)")
            }
        }
    }

    @Test func invalidMessagesAreRefused() throws {
        for item in try #require(try vectors("agetor-messages")["invalid"]?.arrayValue) {
            let name = try #require(item["type"]?.stringValue)
            let value = try #require(item["value"])
            let why = item["why"]?.stringValue ?? ""
            guard MessageType(rawValue: name) != nil else { continue }
            let type = try type(name)
            #expect(throws: ParseError.self, "\(name): \(why)") { _ = try type.init(strict: value, at: name) }
        }
    }

    @Test func aMessageFromTheMacReadsByItsType() throws {
        let bytes = Bytes(#"{"id":"u1","expiresAt":5}"#.utf8)
        #expect(try CoreMessage(type: "unlock-ok", body: bytes) == .unlockOk(UnlockOkMessage(id: "u1", expiresAt: 5)))
        // A type of a newer Mac, and one that only a phone sends.
        #expect(try CoreMessage(type: "something-new", body: bytes) == nil)
        #expect(try CoreMessage(type: "unlock", body: Bytes("{}".utf8)) == nil)
        #expect(throws: ParseError.self) { try CoreMessage(type: "ok", body: bytes) }
        #expect(throws: JSONError.self) { try CoreMessage(type: "ok", body: Bytes(#"{"id":"a","id":"b"}"#.utf8)) }
    }

    @Test func aMessageTheMacWouldRefuseIsNotSent() throws {
        let long = UnsubscribeMessage(sub: String(repeating: "s", count: 65))
        #expect(throws: ParseError.self) { try long.encoded() }
        let space = RequestMessage(id: "a", method: .get, path: "/tasks and", query: nil, body: nil, idem: nil, decision: nil)
        #expect(throws: ParseError.self) { try space.encoded() }
        func request(_ count: Int) -> RequestMessage {
            RequestMessage(id: "a", method: .post, path: "/x", query: nil, body: .string(String(repeating: "é", count: count)), idem: nil, decision: nil)
        }
        #expect(throws: Never.self) { try request(1_048_574).encoded() }
        #expect(throws: ParseError.self) { try request(1_048_575).encoded() }
    }

    @Test func decisionVectors() throws {
        let v = try vectors("agetor-decision")
        let publicKey = try Bytes(hex: #require(v["approvePublic"]?.stringValue))
        for name in ["decision", "unlock"] {
            let item = try #require(v[name])
            let payload = try #require(item["payload"])
            let bytes =
                try name == "decision"
                ? DecisionPayload(strict: payload, at: name).json.canonicalBytes() : UnlockPayload(strict: payload, at: name).json.canonicalBytes()
            let signature = try Bytes(hex: #require(item["sig"]?.stringValue))
            #expect(ES256.verify(publicKey: publicKey, message: bytes, signature: signature))
            #expect(!ES256.verify(publicKey: publicKey, message: bytes + [0], signature: signature))
        }
    }

    @Test func pairingInvitations() throws {
        for item in try #require(try vectors("agetor-qr")["cases"]?.arrayValue) {
            let text = try #require(item["qr"]?.stringValue)
            let payload = try #require(item["payload"])
            let invitation = try PairingInvitation(scanned: text)
            #expect(invitation.corePublicKey.hex == payload["corePub"]?.stringValue)
            #expect(invitation.relayURL == payload["relayUrl"]?.stringValue)
            #expect(invitation.mailbox.hex == payload["mailbox"]?.stringValue)
            #expect(invitation.pairingSecret.hex == payload["pairingSecret"]?.stringValue)
            #expect(invitation.expiresAt == payload["expiresAt"]?.intValue)
            #expect(invitation.macName == payload["macName"]?.stringValue)
            #expect(throws: ParseError.self) { try PairingInvitation(scanned: text + "=") }

            var other = try #require(payload.objectValue)
            other["note"] = "x"
            let extra = try JSONValue.object(other).canonicalBytes().base64url
            #expect(throws: ParseError.self) { try PairingInvitation(scanned: extra) }
        }
        #expect(throws: ParseError.self) { try PairingInvitation(scanned: "") }
        #expect(throws: ParseError.self) { try PairingInvitation(scanned: "https://example.com") }
        #expect(throws: ParseError.self) { try PairingInvitation(scanned: String(repeating: "a", count: 1025)) }
    }
}
