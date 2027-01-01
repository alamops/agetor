import AgetorFeatures
import AgetorModels
import SwiftUI
import UIKit

/// Draws the text of an agent. Everything wraps: nothing hides to the side.
struct MarkdownView: View {
    private let text: MarkdownText

    init(_ text: MarkdownText) { self.text = text }

    var body: some View { MarkdownBlocks(blocks: text.blocks).textSelection(.enabled) }
}

private struct MarkdownBlocks: View {
    let blocks: [MarkdownText.Block]

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { MarkdownBlock(block: $0.element) }
        }
    }
}

private struct MarkdownBlock: View {
    let block: MarkdownText.Block

    var body: some View {
        switch block {
        case .paragraph(let runs): Text(runs.styled).fixedSize(horizontal: false, vertical: true)
        case .heading(let level, let runs):
            Text(runs.styled)
                .font(level == 1 ? .title2.bold() : level == 2 ? .title3.weight(.semibold) : .headline)
                .padding(.top, level < 3 ? 4 : 0)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
        case .code(let code, let language): CodeText(code, language: language)
        case .quote(let blocks):
            HStack(alignment: .top, spacing: 10) {
                Capsule().fill(Color.accentColor.opacity(0.5)).frame(width: 3)
                MarkdownBlocks(blocks: blocks).foregroundStyle(.secondary)
            }
            .fixedSize(horizontal: false, vertical: true)
        case .list(let items):
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(items.enumerated()), id: \.offset) { MarkdownItem(item: $0.element) }
            }
        case .table(let header, let rows): MarkdownTable(header: header, rows: rows)
        case .rule: Divider()
        }
    }
}

private struct MarkdownItem: View {
    let item: MarkdownText.Item

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            switch item.marker {
            case .bullet: Text("•").fontWeight(.heavy).foregroundStyle(.tint).accessibilityHidden(true)
            case .number(let number): Text(verbatim: "\(number).").fontWeight(.semibold).monospacedDigit().foregroundStyle(.tint)
            case .box(let isChecked): Image(systemName: isChecked ? "checkmark.square" : "square").accessibilityLabel(isChecked ? "Done" : "Open")
            }
            MarkdownBlocks(blocks: item.blocks)
        }
    }
}

/// Side by side while there is room, and row by row when a table has too many columns for a phone.
private struct MarkdownTable: View {
    let header: [[MarkdownText.Run]]
    let rows: [[[MarkdownText.Run]]]
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        Group {
            if header.count <= 3, !size.isAccessibilitySize {
                Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 12, verticalSpacing: 6) {
                    GridRow { cells(header).fontWeight(.semibold) }
                    ForEach(Array(rows.enumerated()), id: \.offset) { row in
                        Divider()
                        GridRow { cells(row.element) }
                    }
                }
            } else {
                VStack(alignment: .leading, spacing: 10) {
                    // Otherwise the names stand in front of what each row says.
                    if rows.isEmpty { ForEach(Array(header.enumerated()), id: \.offset) { Text($0.element.styled).bold() } }
                    ForEach(Array(rows.enumerated()), id: \.offset) { row in
                        VStack(alignment: .leading, spacing: 2) {
                            ForEach(Array(row.element.enumerated()), id: \.offset) { cell in
                                Text((header.indices.contains(cell.offset) ? header[cell.offset] + [.init(": ")] : []).styled).bold()
                                    + Text(cell.element.styled)
                            }
                        }
                        Divider()
                    }
                }
            }
        }
        .font(.callout)
    }

    private func cells(_ cells: [[MarkdownText.Run]]) -> some View {
        ForEach(Array(cells.enumerated()), id: \.offset) { Text($0.element.styled).fixedSize(horizontal: false, vertical: true) }
    }
}

struct CodeText: View {
    let code: String
    var language: String?

    init(_ code: String, language: String? = nil) {
        self.code = code.visible
        self.language = language
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let language { Text(language.visible).font(.caption2).foregroundStyle(.secondary) }
            Text(code).font(.footnote.monospaced()).fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(Color.accentColor.opacity(0.07), in: .rect(cornerRadius: 12, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.hairline) }
    }
}

extension [MarkdownText.Run] {
    var styled: AttributedString {
        reduce(into: AttributedString()) { text, run in
            var part = AttributedString(run.text)
            var intent: InlinePresentationIntent = []
            if run.style.contains(.strong) { intent.insert(.stronglyEmphasized) }
            if run.style.contains(.emphasis) { intent.insert(.emphasized) }
            if run.style.contains(.code) { intent.insert(.code) }
            if run.style.contains(.struck) { intent.insert(.strikethrough) }
            if !intent.isEmpty { part.inlinePresentationIntent = intent }
            text += part
        }
    }
}

struct HandoffView: View {
    let handoff: Handoff

    init(handoff: Handoff) { self.handoff = handoff.visible }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if !handoff.purpose.isEmpty { Text(handoff.purpose).font(.headline) }
            if handoff.status == .blocked { Label("The step says that it is blocked", systemImage: "exclamationmark.octagon").foregroundStyle(Color.bad) }
            Text(handoff.summary)
            part("Why", handoff.reason)
            part("Next", handoff.next ?? "")
            list("Files", handoff.artifacts)
            list("Open questions", handoff.openQuestions)
        }
        .font(.callout)
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)
    }

    @ViewBuilder private func part(_ title: String, _ text: String) -> some View {
        if !text.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                Text(text)
            }
        }
    }

    @ViewBuilder private func list(_ title: String, _ items: [String]) -> some View {
        if !items.isEmpty { part(title, items.map { "• \($0)" }.joined(separator: "\n")) }
    }
}
