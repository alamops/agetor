import Foundation

public struct EnvelopeError: Error, Equatable {
    public let reason: String
}

/// One whole message, before it is split into frames or after it was put together again.
public struct AppMessage: Sendable, Equatable {
    public let type: String
    public let id: String
    public let body: Bytes

    public init(type: String, id: String, body: Bytes) {
        self.type = type
        self.id = id
        self.body = body
    }
}

/// `{t, id, ci, cc, b}`, padded to a bucket: the plaintext of one Noise message. A body larger than one chunk is split.
public enum Envelope {
    public static func seal(_ message: AppMessage, chunkBytes: Int = ProtocolConstants.chunkRawBytes) throws -> [Bytes] {
        let body = message.body
        let count = max(1, (body.count + chunkBytes - 1) / chunkBytes)
        guard count <= ProtocolConstants.maxChunksPerMessage else { throw EnvelopeError(reason: "message needs too many chunks") }
        guard body.count <= ProtocolConstants.maxMessageBytes else { throw EnvelopeError(reason: "message too large") }
        return try (0..<count).map { index in
            let part = Bytes(body[(index * chunkBytes)..<min(body.count, (index + 1) * chunkBytes)])
            let json: JSONValue = [
                "t": .string(message.type), "id": .string(message.id), "ci": JSONValue(Int64(index)), "cc": JSONValue(Int64(count)),
                "b": .string(part.base64),
            ]
            return try Padding.pad(json.canonicalBytes())
        }
    }

    struct Chunk {
        let type: String
        let id: String
        let index: Int
        let count: Int
        let bytes: Bytes
    }

    static func open(_ plaintext: Bytes) throws -> Chunk {
        guard let unpadded = try? Padding.unpad(plaintext), let object = (try? JSONValue(strict: unpadded))?.objectValue else {
            throw EnvelopeError(reason: "bad envelope")
        }
        guard object.count == 5, let type = object["t"]?.stringValue, let id = object["id"]?.stringValue,
            let index = object["ci"]?.intValue, let count = object["cc"]?.intValue, let body = object["b"]?.stringValue
        else { throw EnvelopeError(reason: "bad envelope fields") }
        guard (1...64).contains(type.utf16.count), (1...64).contains(id.utf16.count) else { throw EnvelopeError(reason: "bad type or id") }
        guard count >= 1, count <= ProtocolConstants.maxChunksPerMessage, index >= 0, index < count else {
            throw EnvelopeError(reason: "chunk out of range")
        }
        guard let bytes = try? Bytes(base64: body) else { throw EnvelopeError(reason: "bad chunk encoding") }
        return Chunk(type: type, id: id, index: Int(index), count: Int(count), bytes: bytes)
    }
}

/// Puts chunks together again. Chunks of different messages may interleave; the chunks of one message must arrive in order.
public struct Reassembler: Sendable {
    private struct Pending {
        let type: String
        let count: Int
        var next = 0
        var bytes = Bytes()
    }

    /// By the bytes of the id: Swift takes two spellings of "é" as one string.
    private var inflight: [Bytes: Pending] = [:]

    public init() {}

    public var inFlight: Int { inflight.count }

    /// The whole message when its last chunk arrives, nil before that. Any violation throws, and ends the session.
    public mutating func push(_ plaintext: Bytes) throws -> AppMessage? {
        let chunk = try Envelope.open(plaintext)
        let key = Bytes(chunk.id.utf8)
        if inflight[key] == nil {
            guard chunk.index == 0 else { throw EnvelopeError(reason: "chunk out of order") }
            guard inflight.count < ProtocolConstants.maxInflightMessages else { throw EnvelopeError(reason: "too many messages in flight") }
        }
        var pending = inflight.removeValue(forKey: key) ?? Pending(type: chunk.type, count: chunk.count)
        guard pending.type == chunk.type, pending.count == chunk.count else { throw EnvelopeError(reason: "chunk header changed") }
        guard chunk.index == pending.next else {
            throw EnvelopeError(reason: chunk.index < pending.next ? "duplicate chunk" : "chunk out of order")
        }
        guard pending.bytes.count + chunk.bytes.count <= ProtocolConstants.maxMessageBytes else {
            throw EnvelopeError(reason: "message too large")
        }
        pending.bytes += chunk.bytes
        pending.next += 1
        if pending.next == pending.count { return AppMessage(type: pending.type, id: chunk.id, body: pending.bytes) }
        inflight[key] = pending
        return nil
    }
}
