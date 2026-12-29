import AgetorModels
import Foundation

/// What a terminal shows, as the Mac sends it: lines by their number, those of the history first (docs/architecture/phone-terminal.md#the-screen).
public struct TerminalScreen: Sendable, Equatable {
    public let tab: String
    public private(set) var cols = 0
    public private(set) var rows = 0
    /// The number of the oldest line that is still there, and of the first one on the screen itself.
    public private(set) var first: Int64 = 0
    public private(set) var top: Int64 = 0
    public private(set) var cursor: TerminalCursor?
    /// How often everything was replaced: the numbers of the lines then began anew.
    public private(set) var age = 0
    /// The program that runs does its own scrolling.
    public private(set) var scrolls = false
    private var lines: [Int64: TerminalLine] = [:]

    /// The most lines that the phone keeps, whatever the Mac says.
    private static let most: Int64 = 5000

    init(_ update: TerminalScreenMessage) {
        tab = update.tab
        take(update)
    }

    mutating func take(_ update: TerminalScreenMessage) {
        if update.fresh {
            lines = [:]
            age += 1
        }
        (cols, rows) = (Int(update.cols), Int(update.rows))
        (cursor, scrolls) = (update.cursor, update.scrolls)
        top = update.top
        // The numbers come from outside: they say how much is drawn.
        first = max(min(update.first, top), top - Self.most)
        for line in update.lines where line.at >= first && line.at < end {
            lines[line.at] = TerminalLine(at: line.at, wrapped: line.wrapped, runs: line.runs.map { TerminalRun(text: $0.text.withoutHidden, cells: $0.cells, fg: $0.fg, bg: $0.bg, marks: $0.marks) })
        }
        if lines.count > Int(end - first) { lines = lines.filter { $0.key >= first && $0.key < end } }
    }

    /// The number after that of the last line.
    public var end: Int64 { top + Int64(rows) }
    public var count: Int { Int(end - first) }
    public func line(_ at: Int64) -> TerminalLine? { lines[at] }

    private func text(from start: Int64) -> String {
        var text = ""
        for at in start..<end {
            let line = lines[at]
            // A long line goes on over several of these.
            if at > start, line?.wrapped != true { text += "\n" }
            text += line?.runs.filter { $0.marks.map { $0 & TerminalMarks.hidden == 0 } ?? true }.map(\.text).joined() ?? ""
        }
        while text.last?.isWhitespace == true { text.removeLast() }
        return text
    }

    /// All of it, to be copied.
    public var text: String { text(from: first) }
    /// What is on the screen itself, to be read aloud.
    public var visibleText: String { text(from: top) }
}

/// What `marks` of a run is made of.
public enum TerminalMarks {
    public static let bold: Int64 = 1, dim: Int64 = 2, italic: Int64 = 4, underline: Int64 = 8, inverse: Int64 = 16, hidden: Int64 = 32, strike: Int64 = 64
}

/// The colors of a terminal, as red, green and blue in one number.
public enum TerminalPalette {
    private static let standard: [UInt32] = [
        0x2e3436, 0xcc0000, 0x4e9a06, 0xc4a000, 0x3465a4, 0x75507b, 0x06989a, 0xd3d7cf, 0x555753, 0xef2929, 0x8ae234, 0xfce94f, 0x729fcf, 0xad7fa8, 0x34e2e2, 0xeeeeec,
    ]
    /// Those that can't be read as they are on black, and on white.
    private static let onBlack: [Int64: UInt32] = [0: 0x8a8f98, 1: 0xef5350, 4: 0x6ea1e0, 5: 0xb48ab8, 8: 0x8a8d88]
    private static let onWhite: [Int64: UInt32] = [
        1: 0xb3141d, 2: 0x2e7012, 3: 0x7d5c00, 4: 0x2a5aa8, 6: 0x07717a, 7: 0x52525b, 9: 0xc62828, 10: 0x2f7a16, 11: 0x806000, 12: 0x2f68b8, 13: 0x8c4a93, 14: 0x0b7581, 15: 0x18181b,
    ]

    public static func color(_ color: Int64) -> UInt32 {
        if color >= 1 << 24 { return UInt32(color & 0xffffff) }
        if color < 16 { return standard[Int(max(0, color))] }
        if color >= 232 { return UInt32(min(color, 255) - 232) * 0x0a0a0a + 0x080808 }
        func level(_ step: Int64) -> UInt32 { step == 0 ? 0 : UInt32(55 + step * 40) }
        let cube = color - 16
        return level(cube / 36) << 16 | level(cube / 6 % 6) << 8 | level(cube % 6)
    }

    /// Text over the background that every terminal has.
    public static func text(_ color: Int64, onBlack isDark: Bool) -> UInt32 { (isDark ? onBlack : onWhite)[color] ?? self.color(color) }
}
