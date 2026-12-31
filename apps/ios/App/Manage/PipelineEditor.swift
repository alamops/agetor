import AgetorFeatures
import AgetorModels
import SwiftUI

/// A pipeline as a list of its steps. What comes after a step is chosen in the step.
struct PipelineEditor: View {
    @Bindable var form: PipelineForm
    let place: Place

    var body: some View {
        Group {
            if form.isRead {
                CardForm {
                    Section {
                        TextField("Name", text: $form.name)
                        TextField("When to use it (optional)", text: $form.purpose, axis: .vertical).lineLimit(1...5).dictates(into: $form.purpose)
                        TextField("Description (optional)", text: $form.description, axis: .vertical).lineLimit(1...5).dictates(into: $form.description)
                    }
                    steps
                    Section {
                        Stepper("Stops after ^[\(form.maxSteps) step](inflect: true)", value: $form.maxSteps, in: 1...200)
                    } footer: {
                        Text("So that steps that lead back to each other don't go on for ever.")
                    }
                }
            } else if let text = form.problem?.text {
                ContentUnavailableView {
                    Label("It can't be shown", systemImage: "wifi.exclamationmark")
                } description: {
                    Text(text)
                } actions: {
                    AsyncButton { await form.load() } label: { Text("Try again") }.buttonStyle(.other)
                }
            } else {
                Waiting(text: "Reading from your computer")
            }
        }
        .modifier(
            EditorBar(
                title: form.pipeline == nil ? "New pipeline" : "Pipeline", verb: form.pipeline == nil ? "Create" : "Save", isChanged: form.isChanged,
                canSave: form.canSave && form.isChanged, obstacle: form.obstacle, problem: form.isRead ? form.problem : nil,
                save: { if await form.save() { place.panelSteps = [] } }, close: { place.panelSteps = [] })
        )
        .task { await form.load() }
    }

    private var steps: some View {
        Section {
            ForEach(form.steps) { step in
                NavigationLink(value: Panel.Step.step(form, step.id)) { StepLine(step: step, form: form) }
            }
            .onDelete { offsets in for id in offsets.map({ form.steps[$0].id }) { form.remove(id) } }
            .onMove { form.move(from: $0, to: $1) }
            Button("Add a step", systemImage: "plus") {
                let id = form.addStep()
                place.panelSteps.append(.step(form, id))
            }
        } header: {
            HStack {
                Text("Steps")
                Spacer()
                if form.steps.count > 1 { EditButton().font(.footnote) }
            }
        } footer: {
            Text("Every step but your own reviews is done by an Agent. The order here changes nothing: what comes next is chosen in each step.")
        }
    }
}

private struct StepLine: View {
    let step: PipelineForm.Step
    let form: PipelineForm

    private var who: String {
        if step.isReview { return "You review the work" }
        guard let id = step.agent else { return "Nobody yet" }
        return form.mac.library.agent(id)?.name.oneLine ?? "An Agent that is gone"
    }

    private var next: String {
        let names = form.after(step.id).compactMap { form.step($0.to)?.name.oneLine }
        if names.isEmpty { return "Ends the pipeline" }
        return switch step.starts {
        case .all: "Then \(names.joined(separator: " and "))"
        case .chooseSome where names.count > 1: "Then one or more of \(names.joined(separator: ", "))"
        default: "Then \(names.joined(separator: " or "))"
        }
    }

    var body: some View {
        HStack(alignment: .top, spacing: 13) {
            Tile(icon: step.isReview ? "hand.raised.fill" : "gearshape.2.fill", tone: step.isReview ? .asks : .accent, base: 36)
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Text(step.name.isEmpty ? "Without a name" : step.name.oneLine).font(.body.weight(.medium))
                    if form.start == step.id || form.startWith.contains(step.id) {
                        Text("First").font(.caption2.weight(.semibold)).padding(.horizontal, 6).padding(.vertical, 2).foregroundStyle(Color.good).background(Tone.good.light.opacity(0.18), in: .capsule)
                    }
                }
                Text(who).font(.footnote).foregroundStyle(.secondary)
                Text(next).font(.footnote).foregroundStyle(.secondary)
            }
        }
    }
}

struct StepEditor: View {
    let form: PipelineForm
    let id: String
    let place: Place

    var body: some View {
        if let step = form.step(id) {
            StepFields(step: Binding { form.step(id) ?? step } set: { form.change($0) }, form: form, place: place)
        } else {
            // It was removed, and this screen is on its way out.
            Color.clear
        }
    }
}

private struct StepFields: View {
    @Binding var step: PipelineForm.Step
    let form: PipelineForm
    let place: Place

    var body: some View {
        CardForm {
            Section {
                TextField("Name", text: $step.name)
                Picker("Done by", selection: $step.isReview) {
                    Text("An Agent").tag(false)
                    Text("You, as a review").tag(true)
                }
                if !step.isReview {
                    Picker("Agent", selection: $step.agent) {
                        if step.agent == nil { Text("Choose").tag(String?.none) }
                        ForEach(form.mac.library.agents) { Text($0.name.oneLine).tag(String?.some($0.id)) }
                        if let agent = step.agent, form.mac.library.agent(agent) == nil { Text("An Agent that is gone").tag(String?.some(agent)) }
                    }
                }
            } footer: {
                if step.isReview { Text("The pipeline waits here until you accept the work or return it.") }
            }
            Section(step.isReview ? "What to look at" : "Instructions") {
                TextField("What this step does (optional)", text: $step.instructions, axis: .vertical).lineLimit(4...16).dictates(into: $step.instructions)
            }
            next
            before
            if !step.isReview { helpers }
            Button("Delete the step", systemImage: "trash", role: .destructive) {
                place.panelSteps.removeLast()
                form.remove(step.id)
            }
            .listItemTint(.red)
        }
        .navigationTitle(step.name.isEmpty ? "Step" : step.name.oneLine)
        .navigationBarTitleDisplayMode(.inline)
    }

    private var next: some View {
        Section {
            let ways = form.after(step.id)
            ForEach(ways) { way in
                VStack(alignment: .leading, spacing: 4) {
                    Text(form.step(way.to)?.name.oneLine ?? "?").font(.body.weight(.medium))
                    if ways.count > 1, step.starts != .all {
                        TextField("When to take it (optional)", text: Binding { form.ways.first { $0.id == way.id }?.label ?? "" } set: { form.label(way, $0) }).font(.footnote)
                    }
                }
            }
            .onDelete { offsets in for way in offsets.map({ ways[$0] }) { form.disconnect(way) } }
            Menu {
                ForEach(form.others(after: step.id)) { other in Button(other.name.oneLine) { form.connect(step.id, to: other.id) } }
                Divider()
                Button("A new step", systemImage: "plus") {
                    let id = form.addStep(after: step.id)
                    place.panelSteps.append(.step(form, id))
                }
            } label: {
                Label("Add a next step", systemImage: "arrow.turn.down.right")
            }
            if ways.count > 1 {
                Picker("Starts", selection: $step.starts) {
                    Text(step.isReview ? "One, you choose" : "One, its Agent chooses").tag(PipelineTransition.choose)
                    Text(step.isReview ? "One or more, you choose" : "One or more, its Agent chooses").tag(PipelineTransition.chooseSome)
                    Text("All of them").tag(PipelineTransition.all)
                    if case .unknown(let name) = step.starts { Text(name.oneLine).tag(step.starts) }
                }
            }
        } header: {
            Text("What comes next")
        } footer: {
            if form.after(step.id).isEmpty { Text("Without a next step the pipeline ends here.") }
        }
    }

    @ViewBuilder private var before: some View {
        let names = form.before(step.id)
        Section {
            if !step.isReview {
                if form.start == step.id {
                    Label("The pipeline starts here", systemImage: "flag")
                } else {
                    Button("Start the pipeline here", systemImage: "flag") { form.startHere(step.id) }
                    Toggle("Starts together with the first step", isOn: Binding { form.startWith.contains(step.id) } set: { form.startAlong(step.id, $0) })
                }
            }
            if !names.isEmpty { LabeledContent("Comes after", value: names.map(\.oneLine).joined(separator: ", ")) }
            if names.count > 1, !step.isReview {
                Picker("Waits for", selection: $step.waitsForAll) {
                    Text("Any of them").tag(false)
                    Text("All of them").tag(true)
                }
            }
        } header: {
            Text("What comes before")
        }
    }

    private var helpers: some View {
        Section {
            ForEach(form.mac.library.agents) { agent in
                Toggle(isOn: Binding { step.helpers.contains(agent.id) } set: { on in
                    step.helpers.removeAll { $0 == agent.id }
                    if on { step.helpers.append(agent.id) }
                }) { TitledText(agent.name.oneLine, agent.purpose?.visible) }
            }
            if !step.helpers.isEmpty { LimitField(title: "Helpers at once", prompt: "Standard", value: $step.cap, max: 20) }
            Toggle("May use the browser", isOn: Binding { !step.browserOff } set: { step.browserOff = !$0 })
        } header: {
            Text("Helpers")
        } footer: {
            Text("The Agents that this step may give parts of its work to.")
        }
    }
}
