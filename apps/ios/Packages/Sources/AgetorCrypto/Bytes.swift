import Foundation

/// Raw bytes. An array, not `Data`: its indices always start at zero, so a slice can never be read at the wrong offset.
public typealias Bytes = [UInt8]

public struct EncodingError: Error, Equatable, CustomStringConvertible {
    public let description: String
    init(_ description: String) { self.description = description }
}

private let hexDigits = Array("0123456789abcdef".utf8)

private func hexNibble(_ c: UInt8) -> UInt8? {
    switch c {
    case 48...57: c - 48
    case 97...102: c - 87
    default: nil
    }
}

extension Array where Element == UInt8 {
    /// Lowercase hex.
    public var hex: String {
        var out = Bytes()
        out.reserveCapacity(count * 2)
        for b in self {
            out.append(hexDigits[Int(b >> 4)])
            out.append(hexDigits[Int(b & 15)])
        }
        return String(decoding: out, as: UTF8.self)
    }

    /// Strict lowercase hex. Uppercase, an odd length or whitespace throws.
    public init(hex: String) throws {
        let s = Bytes(hex.utf8)
        guard s.count.isMultiple(of: 2) else { throw EncodingError("invalid hex") }
        var out = Bytes()
        out.reserveCapacity(s.count / 2)
        for i in stride(from: 0, to: s.count, by: 2) {
            guard let high = hexNibble(s[i]), let low = hexNibble(s[i + 1]) else { throw EncodingError("invalid hex") }
            out.append(high << 4 | low)
        }
        self = out
    }

    public var base64: String { Data(self).base64EncodedString() }

    /// Strict standard base64 with padding.
    public init(base64: String) throws {
        // Foundation lets some misplaced padding through.
        let s = Bytes(base64.utf8)
        let padding = s.suffix(2).reversed().prefix { $0 == 61 }.count
        let inAlphabet = s.dropLast(padding).allSatisfy { (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 43 || $0 == 47 }
        guard s.count.isMultiple(of: 4), inAlphabet, let data = Data(base64Encoded: base64) else { throw EncodingError("invalid base64") }
        self = Bytes(data)
    }

    /// Base64url without padding.
    public var base64url: String {
        base64
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    /// Strict base64url without padding.
    public init(base64url: String) throws {
        var std = Bytes()
        for c in base64url.utf8 {
            switch c {
            case 65...90, 97...122, 48...57: std.append(c)
            case 45: std.append(43)
            case 95: std.append(47)
            default: throw EncodingError("invalid base64url")
            }
        }
        guard std.count % 4 != 1 else { throw EncodingError("invalid base64url") }
        while !std.count.isMultiple(of: 4) { std.append(61) }
        try self.init(base64: String(decoding: std, as: UTF8.self))
    }

    /// Comparison without a timing channel.
    public func constantTimeEquals(_ other: Bytes) -> Bool {
        guard count == other.count else { return false }
        var difference: UInt8 = 0
        for i in indices { difference |= self[i] ^ other[i] }
        return difference == 0
    }

    public static func random(_ count: Int) -> Bytes {
        var generator = SystemRandomNumberGenerator()
        return (0..<count).map { _ in UInt8.random(in: .min ... .max, using: &generator) }
    }

    var isAllZero: Bool { reduce(0, |) == 0 }
}

func bigEndian(_ value: UInt16) -> Bytes { [UInt8(value >> 8), UInt8(value & 0xff)] }

func bigEndian(_ value: UInt64) -> Bytes { (0..<8).map { UInt8(truncatingIfNeeded: value >> (56 - 8 * $0)) } }
