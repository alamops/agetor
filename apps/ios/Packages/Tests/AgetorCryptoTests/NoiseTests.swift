import CryptoKit
import Foundation
import Testing

@testable import AgetorCrypto

@Suite struct NoiseTests {
    private func publicKey(of secret: Bytes) throws -> Bytes {
        Bytes(try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: secret).publicKey.rawRepresentation)
    }

    /// Runs a vector's messages through both sides and checks every ciphertext.
    private func run(
        _ initiator: Handshake, _ responder: Handshake, messages: [(payload: Bytes, ciphertext: String)], hash: String?, rekeyAfter: Int? = nil
    ) throws {
        var a = initiator
        var b = responder
        let first = try a.writeMessage(messages[0].payload)
        #expect(first.hex == messages[0].ciphertext)
        #expect(try b.readMessage(first) == messages[0].payload)
        let second = try b.writeMessage(messages[1].payload)
        #expect(second.hex == messages[1].ciphertext)
        #expect(try a.readMessage(second) == messages[1].payload)
        var ta = try a.finish()
        var tb = try b.finish()
        #expect(ta.handshakeHash == tb.handshakeHash)
        if let hash { #expect(ta.handshakeHash.hex == hash) }
        for (i, message) in messages.dropFirst(2).enumerated() {
            if i == rekeyAfter {
                try ta.send.rekey()
                try ta.receive.rekey()
                try tb.send.rekey()
                try tb.receive.rekey()
            }
            if i.isMultiple(of: 2) {
                let ciphertext = try ta.send.encrypt(message.payload)
                #expect(ciphertext.hex == message.ciphertext)
                #expect(try tb.receive.decrypt(ciphertext) == message.payload)
            } else {
                let ciphertext = try tb.send.encrypt(message.payload)
                #expect(ciphertext.hex == message.ciphertext)
                #expect(try ta.receive.decrypt(ciphertext) == message.payload)
            }
        }
    }

    @Test(arguments: ["cacophony-nk", "cacophony-nkpsk0", "snow-nk"])
    func upstreamVectors(name: String) throws {
        for v in try Vectors.load(name).list("vectors") {
            let psk = try v["init_psks"]?.arrayValue?.first?.stringValue.map { try Bytes(hex: $0) }
            let pattern: Handshake.Pattern = psk.map { .nkPsk0($0) } ?? .nk
            #expect(pattern.protocolName == (try v.text("protocol_name")))
            let messages = try v.list("messages").map { (payload: try $0.hex("payload"), ciphertext: try $0.text("ciphertext")) }
            try run(
                Handshake(
                    pattern: pattern, role: .initiator, prologue: v.hex("init_prologue"), staticPublicKey: v.hex("init_remote_static"),
                    ephemeral: v.hex("init_ephemeral")),
                Handshake(
                    pattern: pattern, role: .responder(v.hex("resp_static")), prologue: v.hex("resp_prologue"),
                    staticPublicKey: publicKey(of: v.hex("resp_static")), ephemeral: v.hex("resp_ephemeral")),
                messages: messages, hash: v["handshake_hash"]?.stringValue)
        }
    }

    @Test func agetorVectors() throws {
        for v in try Vectors.load("agetor-noise").list("cases") {
            let pattern: Handshake.Pattern = try v.text("pattern") == "NK" ? .nk : .nkPsk0(v.hex("psk"))
            let secret = try v.hex("responderStaticSecret")
            let messages = try v.list("messages").map { (payload: try $0.hex("payload"), ciphertext: try $0.text("ciphertext")) }
            try run(
                Handshake(
                    pattern: pattern, role: .initiator, prologue: v.hex("prologue"), staticPublicKey: publicKey(of: secret),
                    ephemeral: v.hex("initiatorEphemeral")),
                Handshake(
                    pattern: pattern, role: .responder(secret), prologue: v.hex("prologue"), staticPublicKey: publicKey(of: secret),
                    ephemeral: v.hex("responderEphemeral")),
                messages: messages, hash: v.text("handshakeHash"), rekeyAfter: v["rekeyAfterTransportMessages"]?.intValue.map(Int.init))
        }
    }

    private struct Pair {
        var phone: Handshake
        var mac: Handshake
    }

    private func pair(macPrologue: Bytes? = nil, phonePins: Bytes? = nil, psk: (Bytes, Bytes)? = nil) throws -> Pair {
        let secret = Bytes.random(32)
        let key = try publicKey(of: secret)
        let prologue = Derive.prologue(corePublicKey: key)
        return Pair(
            phone: try Handshake(
                pattern: psk.map { .nkPsk0($0.0) } ?? .nk, role: .initiator, prologue: phonePins.map { Derive.prologue(corePublicKey: $0) } ?? prologue,
                staticPublicKey: phonePins ?? key),
            mac: try Handshake(
                pattern: psk.map { .nkPsk0($0.1) } ?? .nk, role: .responder(secret), prologue: macPrologue ?? prologue, staticPublicKey: key))
    }

    @Test func anotherVersionKeyOrSecretFailsTheHandshake() throws {
        let otherKey = try publicKey(of: .random(32))
        for var bad in [
            try pair(macPrologue: Bytes("agetor-remote/2".utf8)), try pair(phonePins: otherKey), try pair(psk: (.random(32), .random(32))),
        ] {
            let first = try bad.phone.writeMessage()
            #expect(throws: NoiseError.self) { try bad.mac.readMessage(first) }
            #expect(throws: NoiseError.failedEarlier) { try bad.mac.readMessage(first) }
        }
    }

    private func transports() throws -> (phone: Handshake.Transport, mac: Handshake.Transport) {
        var p = try pair()
        _ = try p.mac.readMessage(p.phone.writeMessage())
        _ = try p.phone.readMessage(p.mac.writeMessage())
        return (try p.phone.finish(), try p.mac.finish())
    }

    @Test func alteredReplayedAndReorderedMessagesFail() throws {
        var (phone, mac) = try transports()
        let zero = try phone.send.encrypt([0])
        let one = try phone.send.encrypt([1])
        #expect(throws: NoiseError.decryptionFailed) { try mac.receive.decrypt(one) }
        for index in zero.indices {
            var flipped = zero
            flipped[index] ^= 1
            #expect(throws: NoiseError.decryptionFailed) { try mac.receive.decrypt(flipped) }
        }
        #expect(try mac.receive.decrypt(zero) == [0])
        #expect(throws: NoiseError.decryptionFailed) { try mac.receive.decrypt(zero) }
        #expect(try mac.receive.decrypt(one) == [1])
        #expect(throws: NoiseError.messageTooShort) { try mac.receive.decrypt([1, 2, 3]) }
    }

    @Test func rekeyOnOneSideOnlyFails() throws {
        var (phone, mac) = try transports()
        try phone.send.rekey()
        let message = try phone.send.encrypt([5])
        #expect(throws: NoiseError.decryptionFailed) { try mac.receive.decrypt(message) }
        try mac.receive.rekey()
        #expect(try mac.receive.decrypt(message) == [5])
    }

    @Test func misuseIsRefused() throws {
        var p = try pair()
        #expect(throws: NoiseError.outOfTurn) { try p.phone.readMessage(Bytes(repeating: 0, count: 100)) }
        #expect(throws: NoiseError.outOfTurn) { try p.mac.writeMessage() }
        #expect(throws: NoiseError.notComplete) { try p.phone.finish() }
        #expect(throws: NoiseError.messageTooShort) { try p.mac.readMessage([1]) }
        #expect(throws: NoiseError.badKey) { try Handshake(pattern: .nkPsk0([1]), role: .initiator, prologue: [], staticPublicKey: .random(32)) }
        #expect(throws: NoiseError.badKey) { try Handshake(pattern: .nk, role: .initiator, prologue: [], staticPublicKey: [1]) }
        var other = try pair()
        #expect(throws: NoiseError.self) { try other.mac.readMessage(Bytes(repeating: 0, count: 48)) }
    }
}
