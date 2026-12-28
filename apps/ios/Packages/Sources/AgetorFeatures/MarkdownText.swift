import Markdown

/// Text an agent wrote, as the blocks that the app draws with its own views. Nothing in it can act: an image is a word in its place, a
/// link is text that says where it leads, and HTML is shown as it was written.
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

    public init(_ text: String) {
        let text = text.visible
        if Self.isTooDeep(text) {
            blocks = [.paragraph([Run(text)])]
        } else {
            blocks = Document(parsing: text, options: [.disableSmartOpts]).children.compactMap(Self.block)
        }
    }

    /// The parser and this file go one call deeper for each level, and an agent could write enough of them to crash the app. No text that a
    /// person would read comes near these limits.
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
        case let node as HTMLBlock: .code(node.rawHTML.hasSuffix("\n") ? String(node.rawHTML.dropLast()) : node.rawHTML, language: "html")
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
        case let node as Image: say(node.plainText.isEmpty ? "[image]" : "[image: \(node.plainText)]", style)
        case let node as Link:
            inside([])
            // The words of a link can say anything; only the address is true.
            if let address = node.destination, !address.isEmpty, address != node.plainText { say(" (\(address))", style) }
        default: inside([])
        }
    }
}
