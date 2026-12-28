public struct FrameError: Error, Equatable {
    public let reason: String
}

/// A relay frame: `[version][type][fields…]`, big-endian, at most 66 KB. Bytes after the known fields are ignored, so that a newer relay
/// can add some; an unknown type is refused.
public enum RelayFrame: Sendable, Equatable {
    public enum Role: UInt8, Sendable { case core = 1, device = 2 }

    case hello(role: Role, keys: [Bytes])
    case welcome(ids: [Bytes], queued: Int)
    case send(mailbox: Bytes, tag: Bytes, payload: Bytes)
    case deliver(mailbox: Bytes, seq: UInt64, tag: Bytes, payload: Bytes)
    case ack(mailbox: Bytes, seq: UInt64)
    case peer(mailbox: Bytes, present: Bool)
    case full(mailbox: Bytes)
    case replaced(mailbox: Bytes)
    case ping
    case pong

    static let version: UInt8 = 1

    private static func check(_ bytes: Bytes, _ count: Int, _ what: String) throws -> Bytes {
        guard bytes.count == count else { throw FrameError(reason: "\(what) must be \(count) bytes") }
        return bytes
    }

    private static func mailbox(_ bytes: Bytes) throws -> Bytes { try check(bytes, ProtocolConstants.mailboxIdBytes, "mailbox id") }
    private static func tag(_ bytes: Bytes) throws -> Bytes { try check(bytes, ProtocolConstants.sessionTagBytes, "session tag") }

    private static func sized(_ payload: Bytes) throws -> Bytes {
        guard payload.count <= ProtocolConstants.maxNoiseMessageBytes else { throw FrameError(reason: "payload over 65,535 bytes") }
        return bigEndian(UInt16(payload.count)) + payload
    }

    public func encoded() throws -> Bytes {
        let out: Bytes
        switch self {
        case .hello(let role, let keys):
            guard (1...4).contains(keys.count) else { throw FrameError(reason: "hello needs 1 to 4 keys") }
            out = try [1, role.rawValue, UInt8(keys.count)] + keys.flatMap { try Self.check($0, ProtocolConstants.mailboxKeyBytes, "mailbox key") }
        case .welcome(let ids, let queued):
            guard ids.count <= 4 else { throw FrameError(reason: "welcome carries at most 4 ids") }
            out = try [2, UInt8(ids.count)] + ids.flatMap(Self.mailbox) + bigEndian(UInt16(clamping: queued))
        case .send(let mailbox, let tag, let payload):
            out = try [3] + Self.mailbox(mailbox) + Self.tag(tag) + Self.sized(payload)
        case .deliver(let mailbox, let seq, let tag, let payload):
            out = try [4] + Self.mailbox(mailbox) + bigEndian(seq) + Self.tag(tag) + Self.sized(payload)
        case .ack(let mailbox, let seq): out = try [5] + Self.mailbox(mailbox) + bigEndian(seq)
        case .peer(let mailbox, let present): out = try [6] + Self.mailbox(mailbox) + [present ? 1 : 0]
        case .full(let mailbox): out = try [7] + Self.mailbox(mailbox)
        case .replaced(let mailbox): out = try [8] + Self.mailbox(mailbox)
        case .ping: out = [9]
        case .pong: out = [10]
        }
        return [Self.version] + out
    }

    public init(decoding bytes: Bytes) throws {
        guard bytes.count <= ProtocolConstants.maxRelayFrameBytes else { throw FrameError(reason: "frame over 66 KB") }
        guard bytes.count >= 2 else { throw FrameError(reason: "short frame") }
        guard bytes[0] == Self.version else { throw FrameError(reason: "unknown frame version") }
        var reader = Reader(bytes: bytes, offset: 2)
        switch bytes[1] {
        case 1:
            guard let role = Role(rawValue: try reader.byte()) else { throw FrameError(reason: "unknown role") }
            let count = Int(try reader.byte())
            guard (1...4).contains(count) else { throw FrameError(reason: "bad key count") }
            self = .hello(role: role, keys: try (0..<count).map { _ in try reader.take(ProtocolConstants.mailboxKeyBytes) })
        case 2:
            let count = Int(try reader.byte())
            guard count <= 4 else { throw FrameError(reason: "bad id count") }
            let ids = try (0..<count).map { _ in try reader.mailbox() }
            self = .welcome(ids: ids, queued: Int(try reader.integer(2)))
        case 3: self = .send(mailbox: try reader.mailbox(), tag: try reader.take(ProtocolConstants.sessionTagBytes), payload: try reader.sized())
        case 4:
            self = .deliver(
                mailbox: try reader.mailbox(), seq: try reader.integer(8), tag: try reader.take(ProtocolConstants.sessionTagBytes),
                payload: try reader.sized())
        case 5: self = .ack(mailbox: try reader.mailbox(), seq: try reader.integer(8))
        case 6:
            let mailbox = try reader.mailbox()
            let flag = try reader.byte()
            guard flag <= 1 else { throw FrameError(reason: "bad peer flag") }
            self = .peer(mailbox: mailbox, present: flag == 1)
        case 7: self = .full(mailbox: try reader.mailbox())
        case 8: self = .replaced(mailbox: try reader.mailbox())
        case 9: self = .ping
        case 10: self = .pong
        default: throw FrameError(reason: "unknown frame type")
        }
    }

    private struct Reader {
        let bytes: Bytes
        var offset: Int

        mutating func take(_ count: Int) throws -> Bytes {
            guard offset + count <= bytes.count else { throw FrameError(reason: "truncated frame") }
            defer { offset += count }
            return Bytes(bytes[offset..<(offset + count)])
        }

        mutating func byte() throws -> UInt8 { try take(1)[0] }
        mutating func mailbox() throws -> Bytes { try take(ProtocolConstants.mailboxIdBytes) }
        mutating func integer(_ count: Int) throws -> UInt64 { try take(count).reduce(0) { $0 << 8 | UInt64($1) } }
        mutating func sized() throws -> Bytes { try take(Int(try integer(2))) }
    }
}
