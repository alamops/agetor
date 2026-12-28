import Testing

@testable import AgetorCrypto

@Suite struct FramingTests {
    private func frame(_ v: JSONValue) throws -> RelayFrame {
        switch try v.text("type") {
        case "hello":
            .hello(role: try v.text("role") == "core" ? .core : .device, keys: try v.list("keys").map { try Bytes(hex: $0.stringValue ?? "") })
        case "welcome": .welcome(ids: try (v["ids"]?.arrayValue ?? []).map { try Bytes(hex: $0.stringValue ?? "") }, queued: try v.int("queued"))
        case "send": .send(mailbox: try v.hex("mailbox"), tag: try v.hex("tag"), payload: try v.hex("payload"))
        case "deliver": .deliver(mailbox: try v.hex("mailbox"), seq: try sequence(v), tag: try v.hex("tag"), payload: try v.hex("payload"))
        case "ack": .ack(mailbox: try v.hex("mailbox"), seq: try sequence(v))
        case "peer": .peer(mailbox: try v.hex("mailbox"), present: v["present"] == true)
        case "full": .full(mailbox: try v.hex("mailbox"))
        case "replaced": .replaced(mailbox: try v.hex("mailbox"))
        case "ping": .ping
        case "pong": .pong
        case let other: throw MissingField(name: other)
        }
    }

    /// Sequence numbers need 64 bits, so the vectors may write them as text.
    private func sequence(_ v: JSONValue) throws -> UInt64 {
        if let text = v["seq"]?.stringValue, let value = UInt64(text) { return value }
        return UInt64(try v.int("seq"))
    }

    @Test func relayFrameVectors() throws {
        let v = try Vectors.load("agetor-relay-frames")
        for item in try v.list("frames") {
            let expected = try frame(item.at("frame"))
            #expect(try expected.encoded().hex == item.text("hex"))
            #expect(try RelayFrame(decoding: item.hex("hex")) == expected)
        }
        for item in try v.list("refused") {
            let name = try item.text("name")
            #expect(throws: FrameError.self, "\(name)") { try RelayFrame(decoding: item.hex("hex")) }
        }
        let trailing = try v.at("ignoredTrailing")
        #expect(try RelayFrame(decoding: trailing.hex("hex")) == frame(trailing.at("frame")))
    }

    @Test func randomBytesNeverCrashTheFrameParser() {
        for _ in 0..<20_000 {
            var bytes = Bytes.random(Int.random(in: 0...120))
            if bytes.count > 1 {
                bytes[0] = 1
                bytes[1] = UInt8.random(in: 0...11)
            }
            _ = try? RelayFrame(decoding: bytes)
        }
        #expect(throws: FrameError.self) { try RelayFrame(decoding: Bytes(repeating: 1, count: 66 * 1024 + 1)) }
    }

    @Test func envelopeVectors() throws {
        let v = try Vectors.load("agetor-envelope")
        for name in ["single", "chunked"] {
            let item = try v.at(name)
            let message = AppMessage(type: try item.text("t"), id: try item.text("id"), body: try item.hex("body"))
            let chunkBytes = item["chunkBytes"]?.intValue.map(Int.init) ?? ProtocolConstants.chunkRawBytes
            let plaintexts = try Envelope.seal(message, chunkBytes: chunkBytes)
            #expect(plaintexts.map(\.hex) == (try item.list("plaintexts").map { $0.stringValue ?? "" }))
            var reassembler = Reassembler()
            var last: AppMessage?
            for plaintext in plaintexts { last = try reassembler.push(plaintext) }
            #expect(last == message)
            #expect(reassembler.inFlight == 0)
        }
    }

    @Test func chunksOutOfPlaceAreRefused() throws {
        let parts = try Envelope.seal(AppMessage(type: "event", id: "m", body: Bytes(repeating: 0, count: 250)), chunkBytes: 100)
        let other = try Envelope.seal(AppMessage(type: "other", id: "m", body: Bytes(repeating: 0, count: 250)), chunkBytes: 100)
        #expect(parts.count == 3)
        for bad in [[parts[1]], [parts[0], parts[0]], [parts[0], parts[2]], [parts[0], other[1]]] {
            var reassembler = Reassembler()
            #expect(throws: EnvelopeError.self) { for plaintext in bad { _ = try reassembler.push(plaintext) } }
        }
        var full = Reassembler()
        for i in 0..<16 { _ = try full.push(Envelope.seal(AppMessage(type: "x", id: "\(i)", body: Bytes(repeating: 0, count: 250)), chunkBytes: 100)[0]) }
        #expect(throws: EnvelopeError.self) {
            _ = try full.push(Envelope.seal(AppMessage(type: "x", id: "16", body: Bytes(repeating: 0, count: 250)), chunkBytes: 100)[0])
        }
        #expect(throws: EnvelopeError.self) { try Envelope.seal(AppMessage(type: "x", id: "a", body: Bytes(repeating: 0, count: 1025)), chunkBytes: 1) }
    }

    @Test(arguments: [
        "{\"b\":\"\",\"cc\":1,\"ci\":0,\"extra\":1,\"id\":\"b\",\"t\":\"a\"}", "{\"b\":\"\",\"cc\":1,\"ci\":1,\"id\":\"b\",\"t\":\"a\"}",
        "{\"b\":\"!!\",\"cc\":1,\"ci\":0,\"id\":\"b\",\"t\":\"a\"}", "{\"b\":\"\",\"cc\":1.5,\"ci\":0,\"id\":\"b\",\"t\":\"a\"}",
        "{\"b\":\"\",\"cc\":1,\"ci\":0,\"id\":\"\",\"t\":\"a\"}", "[]", "",
    ])
    func malformedEnvelopesAreRefused(text: String) throws {
        let padded = try Padding.pad(Bytes(text.utf8))
        var reassembler = Reassembler()
        #expect(throws: EnvelopeError.self) { try reassembler.push(padded) }
    }
}
