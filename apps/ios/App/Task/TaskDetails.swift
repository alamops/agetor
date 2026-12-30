import AgetorFeatures
import AgetorModels
import SwiftUI

/// Everything else about a task: Git, pull requests, files, subagents.
struct TaskDetails: View {
    let model: TaskModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                if let task = model.task {
                    Section { FactsView(task: task, mac: model.mac, showsBranch: true) }
                    if let git = model.git { GitSection(git: git) }
                    pullRequests(task)
                    if let files = task.sentFiles, !files.isEmpty {
                        Section("Files for you") { ForEach(files, id: \.path) { FileView(path: $0.path, model: model) } }
                    }
                    if !model.subagents.isEmpty {
                        Section("Subagents") { ForEach(model.subagents) { SubagentRow(subagent: $0) } }
                    }
                    if !model.runs.isEmpty {
                        Section("Runs") {
                            ForEach(model.runs) { run in
                                LabeledContent(run.status.words) { Ago(date: Date(timeIntervalSince1970: Double(run.startedAt) / 1000), mac: model.mac) }
                            }
                        }
                    }
                    if !task.prompt.isEmpty { Section("First message") { Text(task.prompt.visible).font(.callout).textSelection(.enabled) } }
                }
            }
            .formLook()
            .navigationTitle("Details")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() }.keyboardShortcut(.cancelAction) } }
        }
        .task {
            async let git: Void = model.readGit()
            try? await model.readSubagents()
            await git
        }
    }

    @ViewBuilder private func pullRequests(_ task: BoardTask) -> some View {
        let all = (task.prs ?? []) + (task.repositories ?? []).flatMap { $0.prs ?? [] }
        if !all.isEmpty {
            Section("Pull requests") {
                ForEach(all, id: \.url) { pull in
                    let name = pull.number.map { "Pull request \($0)" } ?? "Pull request"
                    // The address comes from the task, so it is on screen, and nothing but the web opens.
                    if let url = URL(string: pull.url), url.scheme == "https" {
                        Link(destination: url) {
                            VStack(alignment: .leading) {
                                Text(name)
                                Text(pull.url.visible).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    } else {
                        Text(pull.url.visible)
                    }
                }
            }
        }
    }
}

private struct GitSection: View {
    let git: GitStatus

    var body: some View {
        Section("Git") {
            if let repositories = git.repositories, !repositories.isEmpty {
                ForEach(repositories, id: \.name) { row($0.name, branch: $0.branch, changes: $0.hasChanges, ahead: $0.ahead, upstream: $0.hasUpstream) }
            } else {
                row("Branch", branch: git.branch, changes: git.hasChanges, ahead: git.ahead, upstream: git.hasUpstream)
            }
        }
    }

    private func row(_ name: String, branch: String?, changes: Bool, ahead: Int64, upstream: Bool) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            LabeledContent(name.visible, value: branch?.visible ?? "None")
            Text(
                [
                    changes ? "Changes that are not committed" : "Everything is committed", ahead > 0 ? "\(ahead) to push" : nil,
                    upstream ? nil : "not on a server yet",
                ].compactMap(\.self).joined(separator: ", ")
            )
            .font(.caption)
            .foregroundStyle(.secondary)
        }
    }
}

private struct SubagentRow: View {
    let subagent: Subagent

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text((subagent.description ?? subagent.agentType ?? "Subagent").visible)
            Text(subagent.status.words).font(.caption).foregroundStyle(.secondary)
        }
    }
}

extension RunStatus {
    fileprivate var words: String {
        switch self {
        case .running: "Running"
        case .succeeded: "Done"
        case .failed: "Failed"
        case .cancelled: "Stopped"
        default: rawValue.capitalized
        }
    }
}

extension SubagentStatus { fileprivate var words: String { rawValue.capitalized } }
