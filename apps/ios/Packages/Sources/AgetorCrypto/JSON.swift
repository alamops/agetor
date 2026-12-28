import Foundation

public struct JSONError: Error, Equatable, CustomStringConvertible {
    public let description: String
    public init(_ description: String) { self.description = description }
}

/// A JSON object. Keys keep the order they were read in and are compared byte by byte: Swift's own `String` equality treats two
/// different spellings of "é" as one key, which would make this parser disagree with the core's.
public struct JSONObject: Sendable, Equatable, ExpressibleByDictionaryLiteral {
    public struct Entry: Sendable {
        public let key: String
        public var value: JSONValue
    }

    public private(set) var entries: [Entry]

    public init(entries: [Entry] = []) { self.entries = entries }

    public init(dictionaryLiteral elements: (String, JSONValue)...) {
        entries = []
        for (key, value) in elements { self[key] = value }
    }

    public var count: Int { entries.count }
    public var keys: [String] { entries.map(\.key) }

    private func index(_ key: String) -> Int? {
        entries.firstIndex { $0.key.utf8.elementsEqual(key.utf8) }
    }

    public subscript(key: String) -> JSONValue? {
        get { index(key).map { entries[$0].value } }
        set {
            switch (index(key), newValue) {
            case let (i?, value?): entries[i].value = value
            case let (i?, nil): entries.remove(at: i)
            case let (nil, value?): entries.append(Entry(key: key, value: value))
            case (nil, nil): break
            }
        }
    }

    public static func == (a: JSONObject, b: JSONObject) -> Bool {
        a.count == b.count && a.entries.allSatisfy { b[$0.key] == $0.value }
    }
}

public enum JSONValue: Sendable, Equatable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object(JSONObject)

    public var isNull: Bool { self == .null }
    public var boolValue: Bool? { if case .bool(let v) = self { v } else { nil } }
    public var stringValue: String? { if case .string(let v) = self { v } else { nil } }
    public var arrayValue: [JSONValue]? { if case .array(let v) = self { v } else { nil } }
    public var objectValue: JSONObject? { if case .object(let v) = self { v } else { nil } }
    public var doubleValue: Double? { if case .number(let v) = self { v } else { nil } }

    /// A whole number that JavaScript holds exactly (at most 2^53 - 1).
    public var intValue: Int64? {
        guard case .number(let v) = self, v == v.rounded(.towardZero), abs(v) <= 9_007_199_254_740_991 else { return nil }
        return Int64(v)
    }

    /// The value of a key, or nil when this is not an object or does not have it.
    public subscript(key: String) -> JSONValue? { objectValue?[key] }
}

extension JSONValue: ExpressibleByStringLiteral, ExpressibleByIntegerLiteral, ExpressibleByBooleanLiteral, ExpressibleByNilLiteral,
    ExpressibleByArrayLiteral, ExpressibleByDictionaryLiteral
{
    public init(stringLiteral value: String) { self = .string(value) }
    public init(integerLiteral value: Int64) { self = .number(Double(value)) }
    public init(booleanLiteral value: Bool) { self = .bool(value) }
    public init(nilLiteral: ()) { self = .null }
    public init(arrayLiteral elements: JSONValue...) { self = .array(elements) }
    public init(dictionaryLiteral elements: (String, JSONValue)...) {
        var object = JSONObject()
        for (key, value) in elements { object[key] = value }
        self = .object(object)
    }

    public init(_ value: Int64) { self = .number(Double(value)) }
    /// A string, or null.
    public init(_ value: String?) { self = value.map(JSONValue.string) ?? .null }
}

// MARK: - Canonical form (RFC 8785)

extension JSONValue {
    /// RFC 8785: keys sorted by UTF-16 code unit, numbers in ECMAScript's shortest form, minimal escapes. These are the bytes that
    /// signatures and hashes cover.
    public func canonicalBytes() throws -> Bytes {
        var out = Bytes()
        try write(into: &out)
        return out
    }

    private func write(into out: inout Bytes) throws {
        switch self {
        case .null: out += "null".utf8
        case .bool(let v): out += (v ? "true" : "false").utf8
        case .number(let v): out += try ecmaScriptNumber(v).utf8
        case .string(let v): writeString(v, into: &out)
        case .array(let items):
            out.append(UInt8(ascii: "["))
            for (i, item) in items.enumerated() {
                if i > 0 { out.append(UInt8(ascii: ",")) }
                try item.write(into: &out)
            }
            out.append(UInt8(ascii: "]"))
        case .object(let object):
            out.append(UInt8(ascii: "{"))
            let sorted = object.entries.sorted { $0.key.utf16.lexicographicallyPrecedes($1.key.utf16) }
            for (i, entry) in sorted.enumerated() {
                if i > 0 { out.append(UInt8(ascii: ",")) }
                writeString(entry.key, into: &out)
                out.append(UInt8(ascii: ":"))
                try entry.value.write(into: &out)
            }
            out.append(UInt8(ascii: "}"))
        }
    }
}

private func writeString(_ string: String, into out: inout Bytes) {
    out.append(UInt8(ascii: "\""))
    for c in string.utf8 {
        switch c {
        case 0x22: out += [0x5c, 0x22]
        case 0x5c: out += [0x5c, 0x5c]
        case 0x08: out += [0x5c, UInt8(ascii: "b")]
        case 0x09: out += [0x5c, UInt8(ascii: "t")]
        case 0x0a: out += [0x5c, UInt8(ascii: "n")]
        case 0x0c: out += [0x5c, UInt8(ascii: "f")]
        case 0x0d: out += [0x5c, UInt8(ascii: "r")]
        case 0..<0x20: out += "\\u00\([c].hex)".utf8
        default: out.append(c)
        }
    }
    out.append(UInt8(ascii: "\""))
}

/// ECMAScript's Number-to-string. Swift and JavaScript pick the same shortest digits; only the layout differs.
func ecmaScriptNumber(_ value: Double) throws -> String {
    guard value.isFinite else { throw JSONError("non-finite number") }
    if value == 0 { return "0" }
    let sign = value < 0 ? "-" : ""
    let parts = abs(value).description.lowercased().split(separator: "e")
    let exponent = parts.count == 2 ? Int(parts[1].replacingOccurrences(of: "+", with: "")) ?? 0 : 0
    let mantissa = parts[0].split(separator: ".", omittingEmptySubsequences: false)
    var digits = Array(mantissa[0]) + (mantissa.count == 2 ? Array(mantissa[1]) : [])
    // The value is 0.d1d2d3… × 10^point.
    var point = mantissa[0].count + exponent
    while digits.first == "0" {
        digits.removeFirst()
        point -= 1
    }
    while digits.last == "0" { digits.removeLast() }
    let count = digits.count
    if count <= point, point <= 21 { return sign + String(digits) + String(repeating: "0", count: point - count) }
    if point > 0, point <= 21 { return sign + String(digits[..<point]) + "." + String(digits[point...]) }
    if point > -6, point <= 0 { return sign + "0." + String(repeating: "0", count: -point) + String(digits) }
    let power = point - 1
    let fraction = count > 1 ? "." + String(digits[1...]) : ""
    return sign + String(digits[0]) + fraction + "e" + (power < 0 ? "-" : "+") + String(abs(power))
}

// MARK: - Parser

extension JSONValue {
    /// What to do with half of a surrogate pair, which JavaScript allows in a string and Unicode text does not.
    public enum LoneSurrogates: Sendable { case refuse, replace }

    /// The strict parser every session message goes through: standard JSON only, a duplicate key or an oversized number refused.
    public init(strict bytes: Bytes) throws {
        self = try Self.parse(bytes, maxDepth: 64, loneSurrogates: .refuse)
    }

    public init(strict text: String) throws { try self.init(strict: Bytes(text.utf8)) }

    /// For the body of a response and the data of an event: the same grammar, but text an agent's tool cut in the middle of an emoji
    /// still reads.
    public init(content text: String) throws {
        self = try Self.parse(Bytes(text.utf8), maxDepth: 128, loneSurrogates: .replace)
    }

    private static func parse(_ bytes: Bytes, maxDepth: Int, loneSurrogates: LoneSurrogates) throws -> JSONValue {
        try bytes.withUnsafeBufferPointer { buffer in
            var parser = Parser(input: buffer, maxDepth: maxDepth, loneSurrogates: loneSurrogates)
            return try parser.document()
        }
    }
}

private struct Parser {
    let input: UnsafeBufferPointer<UInt8>
    let maxDepth: Int
    let loneSurrogates: JSONValue.LoneSurrogates
    var i = 0

    init(input: UnsafeBufferPointer<UInt8>, maxDepth: Int, loneSurrogates: JSONValue.LoneSurrogates) {
        self.input = input
        self.maxDepth = maxDepth
        self.loneSurrogates = loneSurrogates
    }

    func fail(_ message: String) -> JSONError { JSONError("\(message) at \(i)") }

    var peek: UInt8? { i < input.count ? input[i] : nil }

    mutating func skipSpace() {
        while let c = peek, c == 0x20 || c == 0x09 || c == 0x0a || c == 0x0d { i += 1 }
    }

    mutating func document() throws -> JSONValue {
        let value = try value(depth: 0)
        skipSpace()
        guard i == input.count else { throw fail("trailing data") }
        return value
    }

    mutating func literal(_ text: StaticString, _ value: JSONValue) throws -> JSONValue {
        let count = text.utf8CodeUnitCount
        guard i + count <= input.count else { throw fail("unexpected token") }
        for k in 0..<count where input[i + k] != text.utf8Start[k] { throw fail("unexpected token") }
        i += count
        return value
    }

    mutating func value(depth: Int) throws -> JSONValue {
        guard depth <= maxDepth else { throw fail("too deep") }
        skipSpace()
        switch peek {
        case UInt8(ascii: "{"): return try object(depth: depth)
        case UInt8(ascii: "["): return try array(depth: depth)
        case UInt8(ascii: "\""): return .string(try string())
        case UInt8(ascii: "t"): return try literal("true", true)
        case UInt8(ascii: "f"): return try literal("false", false)
        case UInt8(ascii: "n"): return try literal("null", nil)
        default: return .number(try number())
        }
    }

    mutating func object(depth: Int) throws -> JSONValue {
        i += 1
        var entries: [JSONObject.Entry] = []
        // Not `Set<Data>`: that hashes only the first 80 bytes, and keys that share them would make this quadratic.
        var seen = Set<Bytes>()
        skipSpace()
        if peek == UInt8(ascii: "}") {
            i += 1
            return .object(JSONObject())
        }
        while true {
            skipSpace()
            guard peek == UInt8(ascii: "\"") else { throw fail("expected key") }
            let key = try string()
            guard seen.insert(Bytes(key.utf8)).inserted else { throw fail("duplicate key") }
            skipSpace()
            guard peek == UInt8(ascii: ":") else { throw fail("expected colon") }
            i += 1
            entries.append(.init(key: key, value: try value(depth: depth + 1)))
            skipSpace()
            switch peek {
            case UInt8(ascii: ","): i += 1
            case UInt8(ascii: "}"):
                i += 1
                return .object(JSONObject(entries: entries))
            default: throw fail("expected , or }")
            }
        }
    }

    mutating func array(depth: Int) throws -> JSONValue {
        i += 1
        var items: [JSONValue] = []
        skipSpace()
        if peek == UInt8(ascii: "]") {
            i += 1
            return .array(items)
        }
        while true {
            items.append(try value(depth: depth + 1))
            skipSpace()
            switch peek {
            case UInt8(ascii: ","): i += 1
            case UInt8(ascii: "]"):
                i += 1
                return .array(items)
            default: throw fail("expected , or ]")
            }
        }
    }

    mutating func number() throws -> Double {
        let start = i
        func isDigit(_ c: UInt8?) -> Bool { c.map { $0 >= 48 && $0 <= 57 } ?? false }
        if peek == UInt8(ascii: "-") { i += 1 }
        guard isDigit(peek) else { throw fail("unexpected token") }
        if peek == UInt8(ascii: "0") { i += 1 } else { while isDigit(peek) { i += 1 } }
        if peek == UInt8(ascii: ".") {
            i += 1
            guard isDigit(peek) else { throw fail("bad number") }
            while isDigit(peek) { i += 1 }
        }
        if peek == UInt8(ascii: "e") || peek == UInt8(ascii: "E") {
            i += 1
            if peek == UInt8(ascii: "+") || peek == UInt8(ascii: "-") { i += 1 }
            guard isDigit(peek) else { throw fail("bad number") }
            while isDigit(peek) { i += 1 }
        }
        guard i - start <= 400 else { throw fail("number too long") }
        let text = String(decoding: UnsafeBufferPointer(rebasing: input[start..<i]), as: UTF8.self)
        guard let value = Double(text), value.isFinite else { throw fail("non-finite number") }
        return value
    }

    mutating func string() throws -> String {
        i += 1
        var out = Bytes()
        var plainStart = i
        while i < input.count {
            let c = input[i]
            if c == UInt8(ascii: "\"") {
                let tail = UnsafeBufferPointer(rebasing: input[plainStart..<i])
                i += 1
                let text = out.isEmpty ? String(validating: tail, as: UTF8.self) : String(validating: out + tail, as: UTF8.self)
                guard let text else { throw fail("bad UTF-8 in string") }
                return text
            }
            if c < 0x20 { throw fail("control character in string") }
            if c != UInt8(ascii: "\\") {
                i += 1
                continue
            }
            out += input[plainStart..<i]
            i += 1
            try escape(into: &out)
            plainStart = i
        }
        throw fail("unterminated string")
    }

    private mutating func escape(into out: inout Bytes) throws {
        guard let c = peek else { throw fail("unterminated string") }
        i += 1
        switch c {
        case UInt8(ascii: "\""), UInt8(ascii: "\\"), UInt8(ascii: "/"): out.append(c)
        case UInt8(ascii: "b"): out.append(0x08)
        case UInt8(ascii: "f"): out.append(0x0c)
        case UInt8(ascii: "n"): out.append(0x0a)
        case UInt8(ascii: "r"): out.append(0x0d)
        case UInt8(ascii: "t"): out.append(0x09)
        case UInt8(ascii: "u"):
            let unit = try hex4()
            var scalar = Unicode.Scalar(unit)
            if (0xd800...0xdbff).contains(unit), i + 1 < input.count, input[i] == UInt8(ascii: "\\"), input[i + 1] == UInt8(ascii: "u") {
                let mark = i
                i += 2
                let low = try hex4()
                if (0xdc00...0xdfff).contains(low) {
                    scalar = Unicode.Scalar(0x10000 + (UInt32(unit) - 0xd800) << 10 + (UInt32(low) - 0xdc00))
                } else {
                    i = mark
                }
            }
            if scalar == nil, loneSurrogates == .refuse { throw fail("lone surrogate") }
            out += Bytes(String(Character(scalar ?? "\u{fffd}")).utf8)
        default: throw fail("bad escape")
        }
    }

    private mutating func hex4() throws -> UInt16 {
        guard i + 4 <= input.count else { throw fail("bad escape") }
        var value: UInt16 = 0
        for _ in 0..<4 {
            let digit: UInt8
            switch input[i] {
            case let c where c >= 48 && c <= 57: digit = c - 48
            case let c where c >= 97 && c <= 102: digit = c - 87
            case let c where c >= 65 && c <= 70: digit = c - 55
            default: throw fail("bad escape")
            }
            value = value << 4 | UInt16(digit)
            i += 1
        }
        return value
    }
}
