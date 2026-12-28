import AgetorCrypto

/// One of a fixed set of words, or `.unknown`: a newer Mac may send a word this version of the app has not heard of.
public protocol LenientChoice {
    init(rawValue: String)
    var rawValue: String { get }
}

/// Reads the body of a response or an event. A field the app does not know is ignored; a field it needs still has to be there and has to
/// have the right type.
enum Lenient {
    static func string(_ value: JSONValue) throws -> String {
        guard let text = value.stringValue else { throw ParseError("expected a string") }
        return text
    }

    static func bool(_ value: JSONValue) throws -> Bool {
        guard let flag = value.boolValue else { throw ParseError("expected a boolean") }
        return flag
    }

    /// A number, cut to a whole one: times and counts are all the app reads.
    static func integer(_ value: JSONValue) throws -> Int64 {
        guard let number = value.doubleValue, number.isFinite, abs(number) <= 9_007_199_254_740_991 else { throw ParseError("expected a number") }
        return Int64(number)
    }

    static func choice<T: LenientChoice>(_ value: JSONValue) throws -> T { T(rawValue: try string(value)) }

    static func array<T>(_ value: JSONValue, _ read: (JSONValue) throws -> T) throws -> [T] {
        guard let items = value.arrayValue else { throw ParseError("expected an array") }
        return try items.map(read)
    }

    static func map<T>(_ value: JSONValue, _ read: (JSONValue) throws -> T) throws -> [String: T] {
        guard let object = value.objectValue else { throw ParseError("expected an object") }
        return Dictionary(try object.entries.map { ($0.key, try read($0.value)) }, uniquingKeysWith: { $1 })
    }
}

struct LenientObject {
    private let object: JSONObject
    private let name: String

    init(_ json: JSONValue, _ name: String) throws {
        guard let object = json.objectValue else { throw ParseError("\(name): expected an object") }
        self.object = object
        self.name = name
    }

    private func read<T>(_ key: String, _ value: JSONValue, _ read: (JSONValue) throws -> T) throws -> T {
        do { return try read(value) } catch let error as ParseError { throw ParseError("\(name).\(key): \(error.description)") }
    }

    func required<T>(_ key: String, _ body: (JSONValue) throws -> T) throws -> T {
        guard let value = object[key] else { throw ParseError("\(name): missing field \(key)") }
        return try read(key, value, body)
    }

    /// Nil when the field is absent or null.
    func optional<T>(_ key: String, _ body: (JSONValue) throws -> T) throws -> T? {
        guard let value = object[key], !value.isNull else { return nil }
        return try read(key, value, body)
    }
}

public struct TodoCount: Sendable, Equatable {
    public var completed: Int64
    public var total: Int64

    public init(completed: Int64, total: Int64) {
        self.completed = completed
        self.total = total
    }

    public init(json: JSONValue) throws {
        let object = try LenientObject(json, "TodoCount")
        completed = try object.required("completed") { try Lenient.integer($0) }
        total = try object.required("total") { try Lenient.integer($0) }
    }
}
