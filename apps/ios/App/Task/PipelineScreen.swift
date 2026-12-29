import AgetorFeatures
import AgetorModels
import SwiftUI

/// A pipeline's run: each step with who does it and how far it is.
struct PipelineScreen: View {
    let place: Place
    let model: TaskModel
    let task: BoardTask

    var body: some View {
        List {
            Section {
                if let status = model.status { StatusLabel(status: status) }
                FactsView(task: task, mac: place.mac, showsBranch: true)
                ProblemText(problem: model.problem)
            }
            if model.canRun || task.crewQueuedAt != nil {
                Section { StartCard(model: model, place: place) }.listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
            }
            if model.canGoOn {
                Section {
                    AsyncButton { await model.retry() } label: { Label("Go on where it was stopped", systemImage: "play") }.disabled(!place.mac.isConnected)
                }
            }
            ForEach(place.mac.gates(of: task.id), id: \.seq) { gate in
                Section { GateCard(gate: gate, place: place) }.listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
            }
            ForEach(model.cards, id: \.id) { card in
                Section { CardView(card: card, place: place) }.listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
            }
            ForEach(model.steps.filter { $0.planToApprove != nil }) { step in
                if let plan = step.planToApprove {
                    Section { PlanCard(plan: plan, task: step, place: place) }.listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
                }
            }
            if let pipeline = model.pipeline {
                if !model.stops.isEmpty { Section("Blocked") { ForEach(model.stops) { StopRow(stop: $0, model: model, place: place) } } }
                Section(pipeline.name.visible) {
                    ForEach(pipeline.steps) { step in
                        if let id = step.taskId { NavigationLink(value: id) { StepRow(step: step) } } else { StepRow(step: step) }
                    }
                }
            }
        }
        .refreshable { model.refresh() }
    }
}

private struct StepRow: View {
    let step: PipelineOverview.Step

    private var look: (icon: String, color: Color) {
        switch step.state {
        case .waiting: ("circle.dashed", .secondary)
        case .running: ("play.circle", .blue)
        case .review: ("hand.raised.fill", .orange)
        case .blocked: ("exclamationmark.octagon.fill", .red)
        case .done: ("checkmark.circle", .green)
        case .failed: ("xmark.circle", .red)
        case .cancelled: ("stop.circle", .secondary)
        }
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Image(systemName: look.icon).foregroundStyle(look.color).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(step.name.visible).font(.body.weight(.medium))
                Text(step.harness?.visible ?? "You").font(.caption).foregroundStyle(.secondary)
                if case .blocked(let message) = step.state { Text(message.visible).font(.footnote).foregroundStyle(.red) }
            }
            Spacer()
            VStack(alignment: .trailing, spacing: 2) {
                Text(step.state.label).font(.footnote).foregroundStyle(.secondary)
                if step.rounds > 1 { Text("Round \(step.rounds)").font(.caption2).foregroundStyle(.secondary) }
            }
        }
    }
}
