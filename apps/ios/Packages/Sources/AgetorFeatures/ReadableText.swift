import AgetorCrypto
import AgetorModels

extension JSONValue {
    /// Every field and value, one on a line, without the marks of JSON.
    public var readable: String { lines(indent: "").joined(separator: "\n") }

    private var scalar: String? {
        switch self {
        case .null: "none"
        case .bool(let value): value ? "yes" : "no"
        case .number: (try? canonicalBytes()).map { String(decoding: $0, as: UTF8.self) } ?? "?"
        case .string(let value): value.visible
        case .array(let items): items.isEmpty ? "none" : nil
        case .object(let object): object.count == 0 ? "none" : nil
        }
    }

    private func lines(indent: String) -> [String] {
        func entry(_ name: String, _ value: JSONValue) -> [String] {
            let deeper = indent + "  "
            guard let scalar = value.scalar else { return ["\(indent)\(name)"] + value.lines(indent: deeper) }
            guard scalar.contains("\n") else { return ["\(indent)\(name) \(scalar)"] }
            return ["\(indent)\(name)"] + scalar.split(separator: "\n", omittingEmptySubsequences: false).map { deeper + $0 }
        }
        switch self {
        case .array(let items) where !items.isEmpty: return items.flatMap { entry("-", $0) }
        case .object(let object) where object.count > 0: return object.entries.flatMap { entry("\($0.key.visible):", $0.value) }
        default: return (scalar ?? "").split(separator: "\n", omittingEmptySubsequences: false).map { indent + $0 }
        }
    }
}
