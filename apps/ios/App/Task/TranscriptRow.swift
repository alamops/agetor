import AgetorCrypto
import AgetorFeatures
import AgetorModels
import SwiftUI
import UIKit

struct TranscriptRow: View {
    let row: Transcript.Row
    let model: TaskModel

    var body: some View {
        switch row.content {
        case .user(let lines): UserMessage(lines: lines)
        case .agent(let text): AgentMessage(text: text).equatable()
        case .handoff(let handoff): Boxed(title: "Handoff", icon: "arrow.right.circle") { HandoffView(handoff: handoff) }
        case .thinking(let text): Folded(title: "Thinking", icon: "brain") { Text(text.visible).font(.callout).foregroundStyle(.secondary) }
        case .tool(let tool): ToolRow(tool: tool, model: model)
        case .news(let headlines):
            Folded(title: "Told of ^[\(headlines.count) change](inflect: true)", icon: "newspaper") {
                Text(headlines.map { "• \($0)" }.joined(separator: "\n").visible).font(.callout)
            }
        case .notice(let text, let task): Notice(text: text, task: task, mac: model.mac)
        case .summary(let line, let text): Folded(title: "\(line.visible)", icon: "text.append") { Text(text.visible).font(.callout).textSelection(.enabled) }
        case .output(let text): Folded(title: "Output", icon: "terminal") { CodeText(text) }
        case .error(let text): Boxed(title: "Error", icon: "exclamationmark.triangle") { CodeText(text) }
        }
    }
}

private struct UserMessage: View {
    let lines: [Transcript.Line]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(lines.enumerated()), id: \.offset) { item in
                let line = item.element
                switch line.tone {
                case .user: Text(line.text.visible)
                case .error: Text(line.text.visible).foregroundStyle(.red)
                case .machine where line.isFolded, .tag where line.isFolded:
                    Folded(title: "\(line.title)", icon: "text.alignleft") { Text(line.text.visible).font(.footnote).foregroundStyle(.secondary) }
                case .machine, .tag:
                    (Text(line.label.visible + " ").foregroundStyle(.secondary) + Text(line.text.visible)).font(.footnote.monospaced())
                }
            }
        }
        .textSelection(.enabled)
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(Color.accentColor.opacity(0.15), in: .rect(cornerRadius: 16))
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.leading, 40)
        .accessibilityElement(children: lines.contains(where: \.isFolded) ? .contain : .combine)
        .accessibilityLabel("You: \(lines.filter { !$0.isFolded }.map(\.text).joined(separator: " "))")
    }
}

extension Transcript.Line {
    /// What Agetor puts in front of the user's words can be pages long.
    fileprivate var isFolded: Bool { [.machine, .tag].contains(tone) && text.utf8.count > 400 }
    fileprivate var title: String {
        switch label {
        case "brief›": "Project brief"
        case "agent›": "Agent instructions"
        default: label.replacing("›", with: "").visible
        }
    }
}

/// Reading the Markdown takes a moment, so it happens again only for another text.
private struct AgentMessage: View, Equatable {
    let text: String

    nonisolated static func == (a: Self, b: Self) -> Bool { a.text == b.text }

    var body: some View { MarkdownView(MarkdownText(text)).frame(maxWidth: .infinity, alignment: .leading) }
}

private struct Boxed<Content: View>: View {
    let title: LocalizedStringKey
    let icon: String
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(title, systemImage: icon).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: 12))
    }
}

/// One line until it is opened.
private struct Folded<Content: View>: View {
    let title: LocalizedStringKey
    let icon: String
    @ViewBuilder let content: Content
    @State private var isOpen = false
    @Environment(\.chatLayout) private var layout

    var body: some View {
        DisclosureGroup(isExpanded: $isOpen) {
            content.frame(maxWidth: .infinity, alignment: .leading).padding(.top, 6)
        } label: {
            Label(title, systemImage: icon).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
        }
        .tint(.secondary)
        .onChange(of: isOpen) { if isOpen { layout?.hasOpened = true } }
    }
}

private struct ToolRow: View {
    let tool: Transcript.Tool
    let model: TaskModel
    @State private var isOpen = false
    @Environment(\.chatLayout) private var layout

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            DisclosureGroup(isExpanded: $isOpen) {
                VStack(alignment: .leading, spacing: 8) {
                    CodeText(tool.input.readable)
                    if let result = tool.result { ToolResult(result: result, model: model) }
                }
                .padding(.top, 6)
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: icon).accessibilityLabel(state)
                    Text(tool.name.visible).fontWeight(.medium)
                    Text(tool.summary.visible).lineLimit(1).truncationMode(.middle)
                }
                .font(.footnote.monospaced())
                .foregroundStyle(tool.result?.isError == true ? AnyShapeStyle(.red) : AnyShapeStyle(.secondary))
            }
            .tint(.secondary)
            .onChange(of: isOpen) { if isOpen { layout?.hasOpened = true } }
            ForEach(tool.files ?? [], id: \.self) { FileView(path: $0, model: model) }
        }
    }

    private var icon: String { tool.result == nil ? "ellipsis.circle" : tool.result?.isError == true ? "xmark.circle" : "checkmark.circle" }
    private var state: String { tool.result == nil ? "Running" : tool.result?.isError == true ? "Failed" : "Done" }
}

private struct ToolResult: View {
    let result: Transcript.Result
    let model: TaskModel
    @State private var full: String?
    @State private var problem: Problem?
    @Environment(\.chatLayout) private var layout

    var body: some View {
        if !result.text.isEmpty || result.truncated != nil {
            CodeText(full ?? result.text)
            if let truncated = result.truncated, full == nil {
                AsyncButton {
                    do throws(Problem) {
                        full = try await model.fullOutput(of: truncated)
                        layout?.hasOpened = true
                    } catch {
                        problem = error
                    }
                } label: {
                    Text("Show full output (\(truncated.fullBytes.formatted(.byteCount(style: .file))))").font(.footnote)
                }
                ProblemText(problem: problem)
            }
        }
    }
}

private struct Notice: View {
    let text: String
    let task: String?
    let mac: MacModel

    var body: some View {
        let label = Text(text.visible).font(.footnote).foregroundStyle(.secondary)
        if let task, mac.tasks[task] != nil {
            NavigationLink(value: task) { Label { label } icon: { Image(systemName: "arrow.right.circle") } }
        } else {
            label.frame(maxWidth: .infinity)
        }
    }
}

/// A file that the agent gives the user: a picture is shown, anything else opens on a tap.
struct FileView: View {
    let path: String
    let model: TaskModel
    @State private var picture: UIImage?
    @State private var problem: Problem?
    @State private var opened: Opened?

    /// What the sheet shows. It is handed over whole, because a sheet that reads another state than the one it opens by can come up empty.
    private struct Opened: Identifiable {
        let id = UUID()
        var picture: UIImage?
        var text: String?
    }

    private var name: String { path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? path }
    private var isPicture: Bool { ["png", "jpg", "jpeg", "gif", "webp", "heic"].contains(name.split(separator: ".").last?.lowercased() ?? "") }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let picture {
                Image(uiImage: picture).resizable().scaledToFit().frame(maxHeight: 320).clipShape(.rect(cornerRadius: 8)).accessibilityLabel(name)
            }
            AsyncButton {
                opened = await read()
            } label: {
                Label(name.visible, systemImage: isPicture ? "photo" : "doc.text").font(.footnote)
            }
            ProblemText(problem: problem)
        }
        .task { if isPicture { picture = await read()?.picture } }
        .sheet(item: $opened) { opened in
            NavigationStack {
                ScrollView([.vertical]) {
                    if let picture = opened.picture { Image(uiImage: picture).resizable().scaledToFit() } else if let text = opened.text { CodeText(text).padding() }
                }
                .navigationTitle(name.visible)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { self.opened = nil } } }
            }
            .endsDictation()
        }
    }

    private func read() async -> Opened? {
        do throws(Problem) {
            let file = try await model.preview(path)
            problem = nil
            guard isPicture else { return Opened(text: String(decoding: file.bytes, as: UTF8.self)) }
            return await Picture.decode(file.bytes).map { Opened(picture: $0) }
        } catch {
            problem = error
            return nil
        }
    }
}
