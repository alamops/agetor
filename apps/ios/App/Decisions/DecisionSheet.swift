import AgetorFeatures
import AgetorModels
import SwiftUI

/// What the user is about to approve: the Mac's own words for it, all of it, and one button that takes Face ID.
struct DecisionSheet: View {
    struct Item: Identifiable {
        let model: DecisionModel
        nonisolated var id: ObjectIdentifier { ObjectIdentifier(model) }
    }

    let item: Item
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let model = item.model
        NavigationStack {
            Group {
                switch model.phase {
                case .gone:
                    ContentUnavailableView("It's over", systemImage: "checkmark.circle", description: Text("This was answered or withdrawn on your computer."))
                default:
                    if let content = model.content { shown(content, model) } else { loading(model) }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background { Sky() }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() }.keyboardShortcut(.cancelAction) } }
        }
        .task { if model.content == nil { await model.load() } }
        .onChange(of: model.phase) { if model.phase == .done { dismiss() } }
        .interactiveDismissDisabled(model.phase == .sending)
    }

    private var title: String {
        switch item.model.subject {
        case .approval(let approval):
            switch approval.kind {
            case .claudePlan, .plan, .editedPlan: "Plan"
            case .resume: "Go on"
            case .start: "Run a task"
            case .trust: "Text from outside"
            case .action: "Asks you"
            default: "Permission"
            }
        case .gate: "Review"
        }
    }

    @ViewBuilder private func loading(_ model: DecisionModel) -> some View {
        if let problem = model.problem {
            ContentUnavailableView {
                Label("It can't be shown", systemImage: "wifi.exclamationmark")
            } description: {
                Text(problem.text ?? "")
            } actions: {
                AsyncButton { await model.load() } label: { Text("Try again") }.buttonStyle(.bordered)
            }
        } else {
            ProgressView()
        }
    }

    private func shown(_ content: DecisionContent, _ model: DecisionModel) -> some View {
        // Not over the text: what is behind the buttons was not seen.
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if content.isWhole {
                        // It says itself whose it is.
                    } else if let task = model.task {
                        Text(task.title.oneLine).font(.headline)
                        FactsView(task: task, mac: model.mac, mode: content.mode, projectName: content.project)
                    } else {
                        if let project = content.project { LabeledContent("Project", value: project.visible) }
                        if let mode = content.mode { LabeledContent("Mode", value: mode.visible) }
                    }
                    ContentView(content: content)
                    if let pick = content.pick { picks(pick.steps, several: pick.several, model) }
                    // Reached is the end when this line is on screen, which it is at once when everything fits.
                    Color.clear.frame(height: 1)
                        .onGeometryChange(for: Bool.self) { proxy in
                            proxy.frame(in: .scrollView).maxY <= (proxy.bounds(of: .scrollView)?.height ?? 0) + 8
                        } action: { if $0 { model.hasSeenEnd = true } }
                }
                .frame(maxWidth: 760, alignment: .leading)
                .padding()
                .frame(maxWidth: .infinity)
            }
            // Other content is read anew, from its start.
            .id(content.bytes)
            actions(model)
        }
    }

    private func picks(_ steps: [DecisionContent.Next], several: Bool, _ model: DecisionModel) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text("What comes next").font(.headline).accessibilityAddTraits(.isHeader)
                Text(several ? "Pick one or more, for when you accept it" : "Pick one, for when you accept it").font(.caption).foregroundStyle(.secondary)
            }
            ForEach(steps) { step in
                let isPicked = model.picked.contains(step.id)
                Button { model.pick(step.id) } label: { PickLabel(text: step.name, more: step.label, isPicked: isPicked, several: several) }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(isPicked ? .isSelected : [])
            }
        }
    }

    @ViewBuilder private func actions(_ model: DecisionModel) -> some View {
        VStack(spacing: 10) {
            ProblemText(problem: model.problem)
            if let obstacle = model.obstacle {
                Text(obstacle).font(.footnote).foregroundStyle(.secondary)
            } else if !model.hasSeenEnd {
                Label("Read to the end first", systemImage: "arrow.down").font(.footnote).foregroundStyle(.secondary)
            } else if model.lacksPick {
                Text("Pick what comes next to accept it").font(.footnote).foregroundStyle(.secondary)
            }
            switch model.subject {
            case .approval(let approval):
                AsyncButton { await model.approve() } label: { Label(approval.verb.visible, systemImage: "faceid").frame(maxWidth: .infinity) }
                    .buttonStyle(.main)
                    .disabled(!model.mayApprove)
            case .gate:
                let comment = Binding { model.comment } set: { model.comment = $0 }
                TextField("A comment. To return it, say what to change", text: comment, axis: .vertical).lineLimit(1...5).dictates(into: comment).field()
                HStack {
                    AsyncButton(sendsText: true) { await model.review(accept: false) } label: { Text("Return it").frame(maxWidth: .infinity) }
                        .buttonStyle(.other)
                        .disabled(!model.mayReturn)
                    AsyncButton(sendsText: true) { await model.review(accept: true) } label: {
                        Label("Accept", systemImage: "faceid").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.main)
                    .disabled(!model.mayApprove)
                }
            }
        }
        .padding()
        .background(.bar)
        .overlay(alignment: .top) { Rectangle().fill(Color.hairline).frame(height: 1) }
        .sensoryFeedback(.success, trigger: model.phase == .done)
    }
}

/// The content that the signature covers, and nothing else.
private struct ContentView: View {
    let content: DecisionContent

    var body: some View {
        switch content.body {
        case .plan(let name, let text):
            AgentBox {
                if let name { Text(name).font(.headline) }
                MarkdownView(MarkdownText(approving: text))
            }
        case .prompt(let question, let choices):
            AgentBox { CodeText(question) }
            options(choices)
        case .permission(let title, let details, let choices):
            AgentBox {
                if let title { Text(title).font(.body.weight(.medium)) }
                CodeText(details)
            }
            options(choices)
        case .gate(let work, let next, _):
            ForEach(Array(work.enumerated()), id: \.offset) { item in
                let work = item.element
                VStack(alignment: .leading, spacing: 8) {
                    Text("From \(work.step)").font(.headline)
                    if let handoff = work.handoff {
                        AgentBox { HandoffView(handoff: handoff) }
                    } else {
                        Label("This step handed nothing on.", systemImage: "exclamationmark.triangle").font(.callout)
                    }
                    if let comment = work.comment { Text("Your comment: \(comment)").font(.callout) }
                }
            }
            if content.pick == nil {
                Text(next.isEmpty ? "Accepting it ends the pipeline." : "Accepting it starts \(next.map(\.name).joined(separator: ", ")).").font(.callout)
            }
        case .start(let start): StartView(start: start)
        case .outside(let label, let url, let authors, let project, let starts):
            VStack(alignment: .leading, spacing: 12) {
                Text(label).font(.headline)
                if let url { Text(url).font(.footnote.monospaced()).textSelection(.enabled) }
                LabeledContent("Written by", value: authors.joined(separator: ", "))
                LabeledContent("Project", value: project)
                Label("Whoever wrote it can write instructions into it. The orchestrator of this project read it, and its tasks go by what it says once you trust it.", systemImage: "exclamationmark.shield")
                    .font(.callout)
                if !starts.isEmpty {
                    Text("These waited for it, and go on at once").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                    AgentBox { ForEach(Array(starts.enumerated()), id: \.offset) { Text("• \($0.element)").font(.callout) } }
                }
            }
        case .action(let action):
            VStack(alignment: .leading, spacing: 12) {
                Text(action.title).font(.headline)
                if let about = action.about {
                    VStack(alignment: .leading, spacing: 4) {
                        CodeText(about.title)
                        if !about.url.isEmpty { Text(about.url).font(.footnote.monospaced()).foregroundStyle(.secondary).textSelection(.enabled) }
                    }
                }
                if !action.details.isEmpty || !action.text.isEmpty {
                    AgentBox {
                        ForEach(Array(action.details.enumerated()), id: \.offset) { Text($0.element).font(.callout) }
                        if !action.text.isEmpty { CodeText(action.text) }
                    }
                }
                ForEach(Array(action.comments.enumerated()), id: \.offset) { item in
                    VStack(alignment: .leading, spacing: 6) {
                        Text(item.element.title).font(.subheadline.weight(.semibold))
                        if let url = item.element.url { Text(url).font(.footnote.monospaced()).foregroundStyle(.secondary).textSelection(.enabled) }
                        CodeText(item.element.text)
                    }
                }
                Label("It asks because \(action.because).", systemImage: "hand.raised").font(.callout)
                whole(action.whole)
            }
        case .paused(let message, let all):
            AgentBox { Text(message).font(.callout) }
            Text("It goes on where it stopped.").font(.callout)
            whole(all)
        case .facts(let text):
            AgentBox { CodeText(text) }
        }
    }

    /// Every field, for whoever wants to check.
    private func whole(_ text: String) -> some View {
        DisclosureGroup("All of its details") { CodeText(text).padding(.top, 6) }.font(.footnote)
    }

    @ViewBuilder private func options(_ choices: [String]) -> some View {
        if choices.count > 1 {
            VStack(alignment: .leading, spacing: 4) {
                Text("What it offers").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                AgentBox { ForEach(Array(choices.enumerated()), id: \.offset) { Text("• \($0.element)").font(.callout) } }
            }
        }
    }
}

/// All that decides what a task runs.
private struct StartView: View {
    let start: DecisionContent.Start

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(start.title).font(.headline)
            Facts(facts: start.facts)
            if !start.held.isEmpty { Label("It waits because \(start.held).", systemImage: "hand.raised").font(.callout) }
            if let why = start.why {
                heading("Why")
                AgentBox { Text(why).font(.callout) }
            }
            heading("What it is told")
            AgentBox { CodeText(start.prompt) }
            ForEach(Array(start.steps.enumerated()), id: \.offset) { item in
                VStack(alignment: .leading, spacing: 6) {
                    Text("Step \(item.offset + 1): \(item.element.name)").font(.subheadline.weight(.semibold))
                    Facts(facts: item.element.facts)
                    if !item.element.instructions.isEmpty { AgentBox { CodeText(item.element.instructions) } }
                }
            }
            heading("Who works on it")
            ForEach(Array(start.agents.enumerated()), id: \.offset) { item in
                VStack(alignment: .leading, spacing: 6) {
                    if let name = item.element.name { Text(name).font(.subheadline.weight(.semibold)) }
                    Facts(facts: item.element.facts)
                    if item.element.runsWithoutAsking { Label("Acts without asking you", systemImage: "bolt.fill").labelStyle(.close).font(.footnote).foregroundStyle(Color.asks) }
                    if !item.element.instructions.isEmpty {
                        Text("Its instructions").font(.caption).foregroundStyle(.secondary)
                        CodeText(item.element.instructions)
                    }
                }
            }
        }
    }

    private func heading(_ text: LocalizedStringKey) -> some View { Text(text).font(.caption.weight(.semibold)).foregroundStyle(.secondary) }

    private struct Facts: View {
        let facts: [DecisionContent.Fact]

        var body: some View {
            Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 12, verticalSpacing: 6) {
                ForEach(Array(facts.enumerated()), id: \.offset) { fact in
                    GridRow {
                        Text(fact.element.name).foregroundStyle(.secondary)
                        Text(fact.element.value)
                    }
                }
            }
            .font(.subheadline)
        }
    }
}
