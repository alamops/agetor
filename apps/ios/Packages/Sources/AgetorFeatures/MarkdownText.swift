import AgetorModels
import Foundation
import Markdown
import Synchronization

/// Text an agent wrote, as the blocks that the app draws with its own views. Nothing in it can act: an image is a word in its place, a
/// link is text that says where it leads, and HTML is shown as it was written.
///
/// Markdown has places whose text nobody sees, such as the definition of a link that nothing uses. A plan that the user approves is read
/// with `init(approving:)`, which hides none.
public struct MarkdownText: Sendable, Equatable {
    public struct Run: Sendable, Equatable {
        public var text: String
        public var style: Style

        public init(_ text: String, _ style: Style = []) {
            self.text = text
            self.style = style
        }
    }

    public struct Style: OptionSet, Sendable {
        public let rawValue: Int
        public init(rawValue: Int) { self.rawValue = rawValue }
        public static let strong = Style(rawValue: 1)
        public static let emphasis = Style(rawValue: 2)
        public static let code = Style(rawValue: 4)
        public static let struck = Style(rawValue: 8)
    }

    public struct Item: Sendable, Equatable {
        /// "•", "3." or a checkbox.
        public var marker: Marker
        public var blocks: [Block]
    }

    public enum Marker: Sendable, Equatable {
        case bullet
        case number(Int)
        case box(checked: Bool)
    }

    public indirect enum Block: Sendable, Equatable {
        case paragraph([Run])
        case heading(Int, [Run])
        case code(String, language: String?)
        case quote([Block])
        case list([Item])
        case table(header: [[Run]], rows: [[[Run]]])
        case rule
    }

    public let blocks: [Block]

    /// Text that the user signs: as it was written when the layout would leave a part of it out.
    public init(approving text: String) {
        let layout = MarkdownText(text)
        self = layout.shows(text.visible) && layout.blocks.allSatisfy({ Self.fits($0, within: 5) }) ? layout : MarkdownText(blocks: [.code(text.visible, language: nil)])
    }

    private init(blocks: [Block]) { self.blocks = blocks }

    /// Whether a phone has room for it. Every quote and list takes some of the width, and a table's names stand beside its rows.
    private static func fits(_ block: Block, within levels: Int) -> Bool {
        guard levels >= 0 else { return false }
        return switch block {
        case .quote(let blocks): blocks.allSatisfy { fits($0, within: levels - 1) }
        case .list(let items): items.allSatisfy { $0.blocks.allSatisfy { fits($0, within: levels - 1) } }
        case .table(_, let rows): !rows.isEmpty
        default: true
        }
    }

    public init(_ text: String) {
        let text = text.visible
        let layout = Self.isTooDeep(text) ? nil : Self.layout(of: text)
        blocks = layout ?? [.paragraph([Run(text)])]
    }

    /// nil for more levels than a screen has room for. SwiftUI goes deeper for each of them too.
    private static func layout(of text: String) -> [Block]? {
        final class Answer: Sendable { let blocks = Mutex<[Block]?>(nil) }
        let (answer, done) = (Answer(), DispatchSemaphore(value: 0))
        // The parser and `block` go one call deeper for each level, and the stack of a usual thread is half a megabyte. The parser's tree
        // is also freed here.
        let thread = Thread {
            let blocks = Document(parsing: text, options: [.disableSmartOpts]).children.compactMap(block)
            if blocks.allSatisfy({ fits($0, within: 12) }) { answer.blocks.withLock { $0 = blocks } }
            done.signal()
        }
        thread.stackSize = 32 << 20
        thread.qualityOfService = .userInteractive
        thread.start()
        done.wait()
        return answer.blocks.withLock { $0 }
    }

    private static func fits(_ block: Block, within levels: Int) -> Bool {
        guard levels >= 0 else { return false }
        return switch block {
        case .quote(let blocks): blocks.allSatisfy { fits($0, within: levels - 1) }
        case .list(let items): items.allSatisfy { $0.blocks.allSatisfy { fits($0, within: levels - 1) } }
        default: true
        }
    }

    /// An agent could write enough levels to use up any stack. No text that a person would read comes near these limits.
    private static func isTooDeep(_ text: String) -> Bool {
        let bytes = text.utf8
        guard bytes.count <= 1 << 20 else { return true }
        // Of the paragraph so far, and of the line so far while there are only markers in it.
        var (marks, leading, onlyMarkers) = (0, 0, true)
        for byte in bytes {
            switch byte {
            case UInt8(ascii: "\n"):
                if onlyMarkers, leading == 0 { marks = 0 }
                (leading, onlyMarkers) = (0, true)
            case UInt8(ascii: " "), UInt8(ascii: "\t"), UInt8(ascii: "\r"):
                if onlyMarkers, byte != UInt8(ascii: "\r") { leading += 1 }
            case UInt8(ascii: ">"), UInt8(ascii: "-"), UInt8(ascii: "+"), UInt8(ascii: "0")...UInt8(ascii: "9"), UInt8(ascii: "."), UInt8(ascii: ")"):
                if onlyMarkers { leading += 1 }
            case UInt8(ascii: "*"), UInt8(ascii: "_"), UInt8(ascii: "~"), UInt8(ascii: "["):
                marks += 1
                if onlyMarkers, byte == UInt8(ascii: "*") { leading += 1 } else { onlyMarkers = false }
            default: onlyMarkers = false
            }
            if marks > 1500 || leading > 200 { return true }
        }
        return false
    }

    private static func block(_ node: any Markup) -> Block? {
        switch node {
        case let node as Paragraph: .paragraph(runs(node))
        case let node as Heading: .heading(node.level, runs(node))
        case let node as CodeBlock:
            .code(node.code.hasSuffix("\n") ? String(node.code.dropLast()) : node.code, language: node.language.flatMap { $0.isEmpty ? nil : $0 })
        case let node as HTMLBlock: .code(node.rawHTML.hasSuffix("\n") ? String(node.rawHTML.dropLast()) : node.rawHTML, language: nil)
        case let node as BlockQuote: .quote(node.children.compactMap(block))
        case let node as UnorderedList: .list(node.listItems.map { item($0, .bullet) })
        case let node as OrderedList:
            .list(node.listItems.enumerated().map { item($1, .number(Int(clamping: node.startIndex) &+ $0)) })
        case let node as Table:
            .table(header: node.head.cells.map { runs($0) }, rows: node.body.rows.map { row in row.cells.map { runs($0) } })
        case is ThematicBreak: .rule
        default: node.childCount > 0 ? .quote(node.children.compactMap(block)) : nil
        }
    }

    private static func item(_ node: ListItem, _ marker: Marker) -> Item {
        Item(marker: node.checkbox.map { .box(checked: $0 == .checked) } ?? marker, blocks: node.children.compactMap(block))
    }

    private static func runs(_ node: any Markup) -> [Run] {
        var out: [Run] = []
        for child in node.children { add(child, [], to: &out) }
        return out
    }

    private static func add(_ node: any Markup, _ style: Style, to out: inout [Run]) {
        func say(_ text: String, _ style: Style) {
            guard !text.isEmpty else { return }
            if out.last?.style == style { out[out.count - 1].text += text } else { out.append(Run(text, style)) }
        }
        func inside(_ more: Style) { for child in node.children { add(child, style.union(more), to: &out) } }
        switch node {
        case let node as Text: say(node.string, style)
        case let node as InlineCode: say(node.code, style.union(.code))
        case let node as InlineHTML: say(node.rawHTML, style.union(.code))
        case is SoftBreak: say(" ", style)
        case is LineBreak: say("\n", style)
        case is Strong: inside(.strong)
        case is Emphasis: inside(.emphasis)
        case is Strikethrough: inside(.struck)
        case let node as Image:
            say("[image\(node.plainText.isEmpty ? "" : ": \(node.plainText)")]", style)
            if let address = node.source, !address.isEmpty { say(" (\(address))", style) }
        case let node as Link:
            inside([])
            // The words of a link can say anything; only the address is true.
            if let address = node.destination, !address.isEmpty, address != node.plainText { say(" (\(address))", style) }
        default: inside([])
        }
    }
}

extension MarkdownText {
    /// Whether every letter and digit of the source is on screen, in its order. The numbers of a list are left out: they are counted anew.
    private func shows(_ source: String) -> Bool {
        func letters(_ text: String) -> [Unicode.Scalar] {
            text.split(whereSeparator: \.isNewline).flatMap { line in
                let rest = line.drop { " \t>-+*".contains($0) }
                let number = rest.prefix { $0.isASCII && $0.isNumber }
                let isItem = !number.isEmpty && [".", ")"].contains(rest.dropFirst(number.count).first)
                return (isItem ? rest.dropFirst(number.count) : rest).unicodeScalars.filter(\.properties.isAlphanumeric)
            }
        }
        return letters(source) == blocks.flatMap(Self.words).flatMap(letters)
    }

    /// The words of a block without what this file adds to them.
    private static func words(_ block: Block) -> [String] {
        func plain(_ runs: [Run]) -> String { runs.map(\.text).joined().replacingOccurrences(of: "[image", with: "[") }
        return switch block {
        case .paragraph(let runs), .heading(_, let runs): [plain(runs)]
        case .code(let text, let language): [language ?? "", text]
        case .quote(let blocks): blocks.flatMap(words)
        case .list(let items): items.flatMap { item in (item.marker == .box(checked: true) ? ["x"] : []) + item.blocks.flatMap(words) }
        case .table(let header, let rows): (header + rows.flatMap(\.self)).map(plain)
        case .rule: []
        }
    }
}

extension Unicode.Scalar.Properties {
    fileprivate var isAlphanumeric: Bool { isAlphabetic || numericType != nil }
}
