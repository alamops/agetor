import AgetorCrypto

extension String {
    /// The text with every character spelled out that would change how the rest is shown without being seen itself: controls, the ones
    /// that turn the direction of writing around, and invisible ones. What the user approves must read as what it is.
    public var visible: String {
        guard unicodeScalars.contains(where: \.hides) else { return self }
        var out = ""
        for scalar in unicodeScalars {
            if scalar.hides { out += "\\u{\(String(scalar.value, radix: 16, uppercase: true))}" } else { out.unicodeScalars.append(scalar) }
        }
        return out
    }
}

extension String {
    /// The start of it on one line, for a title.
    public var oneLine: String {
        let line = split(whereSeparator: \.isNewline).joined(separator: " ").visible
        return line.count > 120 ? line.prefix(120) + "…" : line
    }
}

extension Unicode.Scalar {
    fileprivate var hides: Bool {
        switch value {
        case 0x09, 0x0A: false
        case 0x0D: true
        case 0x00...0x1F, 0x7F...0x9F: true
        // Soft hyphen, zero-width space, direction marks and overrides, line separators, invisible operators, tags. The joiners stay:
        // scripts and emoji are written with them.
        case 0xAD, 0x061C, 0x180E, 0x200B, 0x200E, 0x200F, 0x2028...0x202E, 0x2060...0x206F, 0xFEFF, 0xFFF9...0xFFFB, 0xE0000...0xE007F: true
        default: false
        }
    }
}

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
