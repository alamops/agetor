import AgetorCrypto

public struct ParseError: Error, Equatable, CustomStringConvertible {
    public let description: String
    public init(_ description: String) { self.description = description }
}

/// A message of the protocol. `encoded()` is what goes into an envelope.
public protocol ProtocolMessage: Sendable {
    static var type: MessageType { get }
    var json: JSONValue { get }
    init(strict json: JSONValue, at location: String) throws
}

extension ProtocolMessage {
    /// The canonical bytes, after reading the message back with the same checks the Mac runs: a message that the Mac would refuse (a
    /// comment that is too long, say) fails here, before it is sent.
    public func encoded() throws -> Bytes {
        let json = json
        _ = try Self(strict: json, at: Self.type.rawValue)
        return try json.canonicalBytes()
    }
}

/// The checks of `packages/remote-protocol/src/messages.ts`, one for each kind of field. Every one throws on a value it does not expect.
enum Strict {
    enum Format {
        case any, id, contentHash, path, query, code, relay

        func accepts(_ text: String) -> Bool {
            switch self {
            case .any: true
            case .id: text.utf8.allSatisfy { Self.isLetterOrDigit($0) || "._:~-".utf8.contains($0) } && !text.isEmpty
            case .contentHash:
                text.utf8.starts(with: "sha256:".utf8) && text.utf8.count == 71 && text.utf8.dropFirst(7).allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
            case .path: text.utf8.first == UInt8(ascii: "/") && !text.unicodeScalars.contains { Self.isSpace($0) || $0 == "?" || $0 == "#" }
            case .query: !text.unicodeScalars.contains { Self.isSpace($0) || $0 == "#" }
            case .code: !text.isEmpty && text.utf8.allSatisfy { (97...122).contains($0) || (48...57).contains($0) || $0 == UInt8(ascii: "-") }
            case .relay:
                ["ws://", "wss://"].contains { text.utf8.starts(with: $0.utf8) && text.utf8.count > $0.utf8.count } && !text.unicodeScalars.contains(where: Self.isSpace)
            }
        }

        private static func isLetterOrDigit(_ c: UInt8) -> Bool {
            (48...57).contains(c) || (65...90).contains(c) || (97...122).contains(c)
        }

        /// What `\s` matches in a JavaScript regular expression.
        static func isSpace(_ scalar: Unicode.Scalar) -> Bool {
            switch scalar.value {
            case 0x09...0x0d, 0x20, 0xa0, 0x1680, 0x2000...0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff: true
            default: false
            }
        }
    }

    /// A message with bytes is its JSON, a line feed and the bytes. Canonical JSON has no line feed.
    static func split(_ body: Bytes, maxBytes: Int) throws -> (head: Bytes, bytes: Bytes) {
        guard maxBytes > 0 else { return (body, []) }
        guard let end = body.firstIndex(of: UInt8(ascii: "\n")) else { throw ParseError("no bytes") }
        let bytes = body[(end + 1)...]
        guard (1...maxBytes).contains(bytes.count) else { throw ParseError("bytes: bad length") }
        return (Bytes(body[..<end]), Bytes(bytes))
    }

    static func string(_ value: JSONValue, _ length: ClosedRange<Int>, _ format: Format, at location: String) throws -> String {
        guard let text = value.stringValue else { throw ParseError("\(location): expected a string") }
        // JavaScript counts UTF-16 units.
        guard length.contains(text.utf16.count) else { throw ParseError("\(location): bad length") }
        guard format.accepts(text) else { throw ParseError("\(location): bad format") }
        return text
    }

    static func integer(_ value: JSONValue, _ range: ClosedRange<Int64>, at location: String) throws -> Int64 {
        guard let number = value.intValue else { throw ParseError("\(location): expected an integer") }
        guard range.contains(number) else { throw ParseError("\(location): out of range") }
        return number
    }

    static func bool(_ value: JSONValue, at location: String) throws -> Bool {
        guard let flag = value.boolValue else { throw ParseError("\(location): expected a boolean") }
        return flag
    }

    static func literal(_ value: JSONValue, _ expected: String, at location: String) throws -> String {
        guard let text = value.stringValue, text.utf8.elementsEqual(expected.utf8) else { throw ParseError("\(location): must be \(expected)") }
        return expected
    }

    static func literal(_ value: JSONValue, _ expected: Int64, at location: String) throws -> Int64 {
        guard value.intValue == expected else { throw ParseError("\(location): must be \(expected)") }
        return expected
    }

    static func literal(_ value: JSONValue, _ expected: Bool, at location: String) throws -> Bool {
        guard value.boolValue == expected else { throw ParseError("\(location): must be \(expected)") }
        return expected
    }

    static func hex(_ value: JSONValue, bytes: Int, at location: String) throws -> Bytes {
        guard let text = value.stringValue, let decoded = try? Bytes(hex: text), decoded.count == bytes else {
            throw ParseError("\(location): expected \(bytes) bytes of lowercase hex")
        }
        return decoded
    }

    static func base64(_ value: JSONValue, maxBytes: Int, at location: String) throws -> Bytes {
        guard let text = value.stringValue, let decoded = try? Bytes(base64: text) else { throw ParseError("\(location): expected base64") }
        // The Mac's parser counts whole groups of four characters.
        guard decoded.count <= maxBytes + 2 else { throw ParseError("\(location): too long") }
        return decoded
    }

    static func json(_ value: JSONValue, maxChars: Int, at location: String) throws -> JSONValue {
        // The canonical text is as long as JavaScript's: only the order of the keys differs.
        guard String(decoding: try value.canonicalBytes(), as: UTF8.self).utf16.count <= maxChars else { throw ParseError("\(location): too large") }
        return value
    }

    static func nullable<T>(_ value: JSONValue, _ read: (JSONValue) throws -> T) throws -> T? {
        value.isNull ? nil : try read(value)
    }

    static func array<T>(_ value: JSONValue, max: Int, at location: String, _ read: (JSONValue) throws -> T) throws -> [T] {
        guard let items = value.arrayValue else { throw ParseError("\(location): expected an array") }
        guard items.count <= max else { throw ParseError("\(location): too many items") }
        return try items.map(read)
    }

    static func choice<T: RawRepresentable>(_ value: JSONValue, at location: String) throws -> T where T.RawValue == String {
        guard let text = value.stringValue, let choice = T(rawValue: text) else { throw ParseError("\(location): unknown value") }
        return choice
    }
}

/// An object with exactly the fields it may have.
struct StrictObject {
    private let object: JSONObject
    private let location: String

    init(_ json: JSONValue, fields: [String], at location: String) throws {
        guard let object = json.objectValue else { throw ParseError("\(location): expected an object") }
        for key in object.keys where !fields.contains(where: { $0.utf8.elementsEqual(key.utf8) }) {
            throw ParseError("\(location): unknown field")
        }
        self.object = object
        self.location = location
    }

    subscript(key: String) -> JSONValue? { object[key] }

    func required(_ key: String) throws -> JSONValue {
        guard let value = object[key] else { throw ParseError("\(location): missing field \(key)") }
        return value
    }
}
