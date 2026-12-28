import Foundation

@testable import AgetorCrypto

struct MissingField: Error { let name: String }

/// The vectors every implementation of the protocol must pass, read from the repository.
enum Vectors {
    static func load(_ name: String, file: String = #filePath) throws -> JSONValue {
        var url = URL(filePath: file)
        for _ in 0..<6 { url.deleteLastPathComponent() }
        url.append(path: "packages/remote-protocol/vectors/\(name).json")
        return try JSONValue(content: String(contentsOf: url, encoding: .utf8))
    }
}

extension JSONValue {
    func text(_ key: String) throws -> String {
        guard let value = self[key]?.stringValue else { throw MissingField(name: key) }
        return value
    }

    func hex(_ key: String) throws -> Bytes { try Bytes(hex: text(key)) }

    func int(_ key: String) throws -> Int {
        guard let value = self[key]?.intValue else { throw MissingField(name: key) }
        return Int(value)
    }

    func list(_ key: String) throws -> [JSONValue] {
        guard let value = self[key]?.arrayValue, !value.isEmpty else { throw MissingField(name: key) }
        return value
    }

    func at(_ key: String) throws -> JSONValue {
        guard let value = self[key] else { throw MissingField(name: key) }
        return value
    }
}
