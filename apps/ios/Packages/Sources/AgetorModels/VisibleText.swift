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
