import AgetorFeatures
import AgetorModels
import SwiftUI

/// A pipeline's run: each step with who does it and how far it is.
struct PipelineScreen: View {
    let place: Place
    let model: TaskModel
    let task: BoardTask

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                VStack(alignment: .leading, spacing: 12) {
                    if let status = model.status {
                        StatusLabel(status: status).padding(.horizontal, 10).padding(.vertical, 5).background(status.tone.light.opacity(0.18), in: .capsule)
                    }
                    FactsView(task: task, mac: place.mac, showsBranch: true)
                    ProblemText(problem: model.problem)
                }
                .padding(16)
                .card(model.isWorking ? .works : nil)
                StartCard(model: model, place: place)
                if model.canGoOn {
                    AsyncButton { await model.retry() } label: { Label("Go on where it was stopped", systemImage: "play.fill").frame(maxWidth: .infinity) }
                        .buttonStyle(.main)
                        .disabled(!place.mac.isConnected)
                }
                ForEach(place.mac.gates(of: task.id), id: \.seq) { GateCard(gate: $0, place: place) }
                ForEach(model.cards, id: \.id) { CardView(card: $0, place: place) }
                ForEach(model.steps.filter { $0.planToApprove != nil }) { step in
                    if let plan = step.planToApprove { PlanCard(plan: plan, task: step, place: place) }
                }
                if let pipeline = model.pipeline {
                    if !model.stops.isEmpty {
                        PartTitle(text: "Blocked").padding(.top, 8)
                        ForEach(model.stops) { StopRow(stop: $0, model: model, place: place).padding(16).frame(maxWidth: .infinity, alignment: .leading).card(.bad) }
                    }
                    PartTitle(text: pipeline.name.visible).padding(.top, 8)
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(pipeline.steps.enumerated()), id: \.element.id) { item in
                            let isLast = item.offset == pipeline.steps.count - 1
                            if let id = item.element.taskId {
                                NavigationLink(value: id) { StepRow(step: item.element, isLast: isLast, opens: true) }.buttonStyle(.press)
                            } else {
                                StepRow(step: item.element, isLast: isLast, opens: false)
                            }
                        }
                    }
                    .padding(16)
                    .card()
                }
            }
            .frame(maxWidth: 760)
            .padding()
            .frame(maxWidth: .infinity)
        }
        .background { Sky(asks: !model.cards.isEmpty) }
        .refreshable { model.refresh() }
    }
}

/// A step on the line that goes through all of them.
private struct StepRow: View {
    let step: PipelineOverview.Step
    let isLast: Bool
    let opens: Bool
    @ScaledMetric private var scale = 1.0
    @Environment(\.dynamicTypeSize) private var type

    private var look: (icon: String, tone: Tone) {
        switch step.state {
        case .waiting: ("circle.dashed", .quiet)
        case .running: ("play.fill", .works)
        case .review: ("hand.raised.fill", .asks)
        case .blocked: ("exclamationmark.octagon.fill", .bad)
        case .done: ("checkmark", .good)
        case .failed: ("xmark", .bad)
        case .cancelled: ("stop.fill", .quiet)
        }
    }

    private var isRunning: Bool { if case .running = step.state { true } else { false } }

    var body: some View {
        let look = look
        let size = 34 * min(scale, 1.5)
        HStack(alignment: .top, spacing: 13) {
            Image(systemName: look.icon)
                .font(.system(size: size * 0.4, weight: .bold))
                .foregroundStyle(look.tone.ink)
                .contentTransition(.symbolEffect(.replace))
                .frame(width: size, height: size)
                .background(look.tone.light.opacity(0.17), in: .circle)
                .overlay { if isRunning { Spinner(width: 2.2) } }
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(step.name.visible).font(.body.weight(.semibold))
                Text(step.harness?.visible ?? "You").font(.caption).foregroundStyle(.secondary)
                if case .blocked(let message) = step.state { Text(message.visible).font(.footnote).foregroundStyle(Color.bad) }
                // Beside the name there is no room for it then.
                if type.isAccessibilitySize { state(look.tone) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if !type.isAccessibilitySize { VStack(alignment: .trailing, spacing: 2) { state(look.tone) } }
            if opens { Image(systemName: "chevron.right").font(.footnote.weight(.bold)).foregroundStyle(.tertiary).padding(.top, 3).accessibilityHidden(true) }
        }
        .padding(.bottom, isLast ? 0 : 22)
        .background(alignment: .topLeading) {
            if !isLast { Capsule().fill(look.tone.light.opacity(0.35)).frame(width: 2).padding(.top, size + 4).padding(.bottom, 4).padding(.leading, size / 2 - 1) }
        }
        .contentShape(.rect)
    }

    @ViewBuilder private func state(_ tone: Tone) -> some View {
        Text(step.state.label).font(.footnote.weight(.medium)).foregroundStyle(tone.ink)
        if step.rounds > 1 { Text("Round \(step.rounds)").font(.caption2).foregroundStyle(.secondary) }
    }
}
