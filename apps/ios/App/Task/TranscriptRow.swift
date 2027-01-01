import AgetorCrypto
import AgetorFeatures
import AgetorModels
import SwiftUI
import UIKit

struct TranscriptRow: View {
    let row: Transcript.Row
    let model: TaskModel
    /// The row above is something that the agent did too, and a line goes from there to here.
    var isJoined = false

    var body: some View {
        switch row.content {
        case .user(let lines): UserMessage(lines: lines)
        case .agent(let text): AgentMessage(text: text).equatable()
        case .handoff(let handoff): Boxed(title: "Handoff", icon: "arrow.right.circle") { HandoffView(handoff: handoff) }
        case .thinking(let text): Folded(title: "Thinking", icon: "sparkles", isJoined: isJoined) { Text(text.visible).font(.callout).foregroundStyle(.secondary) }
        case .tool(let tool): ToolRow(tool: tool, model: model, isJoined: isJoined)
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
                case .error: Label(line.text.visible, systemImage: "exclamationmark.triangle.fill").labelStyle(.close)
                case .machine where line.isFolded, .tag where line.isFolded:
                    DisclosureGroup { Text(line.text.visible).font(.footnote).foregroundStyle(.white.opacity(0.85)).frame(maxWidth: .infinity, alignment: .leading) } label: {
                        Label(line.title, systemImage: "text.alignleft").labelStyle(.close).font(.footnote.weight(.semibold))
                    }
                case .machine, .tag:
                    (Text(line.label.visible + " ").foregroundStyle(.white.opacity(0.92)) + Text(line.text.visible)).font(.footnote.monospaced())
                }
            }
        }
        .textSelection(.enabled)
        .foregroundStyle(.white)
        .tint(.white)
        .padding(.horizontal, 16)
        .padding(.vertical, 11)
        .background(.steel, in: UnevenRoundedRectangle(topLeadingRadius: 21, bottomLeadingRadius: 21, bottomTrailingRadius: 6, topTrailingRadius: 21, style: .continuous))
        .shadow(color: Color(hex: 0x1449B8).opacity(0.22), radius: 9, y: 4)
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.leading, 44)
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
        .padding(16)
        .card(radius: 18)
    }
}

/// One line until it is opened.
private struct Folded<Content: View>: View {
    let title: LocalizedStringKey
    let icon: String
    var isJoined = false
    @ViewBuilder let content: Content
    @State private var isOpen = false
    @Environment(\.chatLayout) private var layout

    var body: some View {
        DisclosureGroup(isExpanded: $isOpen) {
            content.frame(maxWidth: .infinity, alignment: .leading)
        } label: {
            HStack(spacing: 10) {
                ActivityMark(icon: icon, isJoined: isJoined).accessibilityHidden(true)
                Text(title).font(.footnote.weight(.medium)).foregroundStyle(.secondary).lineLimit(1)
            }
        }
        .disclosureGroupStyle(.activity)
        .onChange(of: isOpen) { layout?.notes(isOpen ? .opens : .closes) }
    }
}

private struct ToolRow: View {
    let tool: Transcript.Tool
    let model: TaskModel
    var isJoined = false
    @State private var isOpen = false
    @Environment(\.chatLayout) private var layout

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            DisclosureGroup(isExpanded: $isOpen) {
                VStack(alignment: .leading, spacing: 8) {
                    CodeText(tool.input.readable)
                    if let result = tool.result { ToolResult(result: result, model: model) }
                }
            } label: {
                HStack(spacing: 10) {
                    ActivityMark(icon: icon, isJoined: isJoined, isRunning: tool.result == nil && model.isWorking, hasFailed: tool.result?.isError == true).accessibilityLabel(state)
                    Text(tool.name.visible).font(.footnote.weight(.semibold)).lineLimit(1).truncationMode(.middle).layoutPriority(1)
                    Text(tool.summary.visible).font(.footnote.monospaced()).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                }
                .foregroundStyle(tool.result?.isError == true ? AnyShapeStyle(Color.bad) : AnyShapeStyle(.primary))
            }
            .disclosureGroupStyle(.activity)
            .onChange(of: isOpen) { layout?.notes(isOpen ? .opens : .closes) }
            ForEach(tool.files ?? [], id: \.self) { FileView(path: $0, model: model) }
        }
    }

    /// What kind of thing it did, by the names that coding agents give their tools.
    private var icon: String {
        if tool.result?.isError == true { return "xmark" }
        if isOpenEnded { return "ellipsis" }
        let name = tool.name.lowercased()
        let kinds = [
            ("terminal", ["bash", "shell", "exec", "command", "terminal"]), ("pencil", ["edit", "write", "patch"]), ("magnifyingglass", ["grep", "glob", "search", "find"]),
            ("doc.text", ["read", "view", "cat"]), ("globe", ["web", "fetch", "browser"]), ("person.2", ["task", "agent"]),
        ]
        return kinds.first { $0.1.contains(where: name.contains) }?.0 ?? "wrench.adjustable"
    }
    /// It waits for the user, or was stopped before it was done.
    private var isOpenEnded: Bool { tool.result == nil && !model.isWorking }
    private var state: String { isOpenEnded ? "Not finished" : tool.result == nil ? "Running" : tool.result?.isError == true ? "Failed" : "Done" }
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
                    layout?.notes(.opens)
                    do throws(Problem) {
                        full = try await model.fullOutput(of: truncated)
                        layout?.notes(.grows)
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
        let label = Text(text.visible).font(.footnote.weight(.medium)).foregroundStyle(Color.secondary)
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
                Image(uiImage: picture).resizable().scaledToFit().frame(maxHeight: 320).clipShape(.rect(cornerRadius: 14, style: .continuous)).accessibilityLabel(name)
            }
            AsyncButton {
                opened = await read()
            } label: {
                Label(name.visible, systemImage: isPicture ? "photo" : "doc.text").font(.footnote.weight(.semibold))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(Tone.accent.light.opacity(0.14), in: .rect(cornerRadius: 12, style: .continuous))
            }
            .buttonStyle(.press)
            ProblemText(problem: problem)
        }
        .task { if isPicture { picture = await read()?.picture } }
        .sheet(item: $opened) { opened in
            NavigationStack {
                ScrollView([.vertical]) {
                    if let picture = opened.picture { Image(uiImage: picture).resizable().scaledToFit() } else if let text = opened.text { CodeText(text).padding() }
                }
                .formLook()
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
