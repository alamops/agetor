import AgetorFeatures
import AgetorModels
import SwiftUI

/// Something the task waits for, with what can be done about it here.
struct CardView: View {
    let card: InteractionCard
    let place: Place

    var body: some View {
        switch card {
        case .question(let card): QuestionView(card: card, place: place)
        case .prompt(let card): PromptView(card: card, place: place)
        case .permission(let card): PermissionView(card: card, place: place)
        }
    }
}

struct CardFrame<Content: View>: View {
    let title: String
    let icon: String
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(title, systemImage: icon).font(.headline)
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(.orange.opacity(0.08), in: .rect(cornerRadius: 14))
        .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(.orange.opacity(0.6)) }
    }
}

/// Runs something on the Mac and shows what went wrong.
private struct CardButton: View {
    let title: String
    var role: ButtonRole?
    @Binding var problem: Problem?
    let action: @MainActor () async throws(Problem) -> Void

    var body: some View {
        AsyncButton(role: role) {
            do throws(Problem) {
                try await action()
                problem = nil
            } catch {
                problem = error.text == nil ? nil : error
            }
        } label: {
            Text(title).frame(maxWidth: .infinity)
        }
        .buttonStyle(.bordered)
    }
}

private struct QuestionView: View {
    let card: QuestionCard
    let place: Place
    @State private var problem: Problem?

    private var form: QuestionForm {
        get { place.forms[card.id] ?? QuestionForm(card) }
        nonmutating set { place.forms[card.id] = newValue }
    }

    var body: some View {
        CardFrame(title: "Asks you", icon: "questionmark.bubble") {
            AgentBox {
                if let title = card.title { Text(title.visible).font(.subheadline).foregroundStyle(.secondary) }
                ForEach(form.card.questions.indices, id: \.self) { index in
                    if index > 0 { Divider() }
                    question(index)
                }
            }
            ProblemText(problem: problem)
            AsyncButton { await answer() } label: { Text("Send the answer").frame(maxWidth: .infinity) }
                .buttonStyle(.borderedProminent)
                .disabled(!form.isComplete || !canAct)
            if form.canSkip {
                CardButton(title: "Skip", problem: $problem) { () async throws(Problem) in try await place.mac.skip(form.card) }.disabled(!canAct)
            }
            if !place.mac.may(.respond) { Text("This phone may only watch.").font(.footnote).foregroundStyle(.secondary) }
        }
    }

    private var canAct: Bool { place.mac.isConnected && place.mac.may(.respond) }

    private func answer() async {
        do throws(Problem) {
            try await place.mac.answer(form)
            place.forms[card.id] = nil
            problem = nil
        } catch {
            problem = error.text == nil ? nil : error
        }
    }

    @ViewBuilder private func question(_ index: Int) -> some View {
        let question = form.card.questions[index]
        VStack(alignment: .leading, spacing: 10) {
            Text(question.question.visible).font(.body.weight(.medium)).accessibilityAddTraits(.isHeader)
            if question.multiSelect == true { Text("Pick as many as you like").font(.caption).foregroundStyle(.secondary) }
            ForEach(question.options.indices, id: \.self) { option in
                let isPicked = form.answers[index].picks.contains(option)
                Button { form.pick(option, of: index) } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Image(
                            systemName: question.multiSelect == true
                                ? (isPicked ? "checkmark.square.fill" : "square") : (isPicked ? "largecircle.fill.circle" : "circle"))
                            .foregroundStyle(isPicked ? AnyShapeStyle(.tint) : AnyShapeStyle(.secondary))
                        VStack(alignment: .leading, spacing: 2) {
                            Text(question.options[option].label.visible)
                            if let description = question.options[option].description, !description.isEmpty {
                                Text(description.visible).font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                        Spacer(minLength: 0)
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isPicked ? .isSelected : [])
                if let preview = question.options[option].preview, !preview.isEmpty, isPicked { CodeText(preview.visible) }
            }
            if form.takesWords(index) {
                TextField(question.options.isEmpty ? "Your answer" : "Something else, or a note", text: Binding { form.answers[index].words } set: { form.answers[index].words = $0 }, axis: .vertical)
                    .lineLimit(1...6)
                    .textFieldStyle(.roundedBorder)
            }
        }
    }
}

private struct PromptView: View {
    let card: PromptCard
    let place: Place
    @State private var problem: Problem?

    /// What a yes needs a signature for, and what only the Mac may answer.
    private func approval(_ choice: PromptChoice) -> Approval? {
        switch choice.phoneAnswer {
        case .once: Approval(.prompt(card: card.id, choice: choice), of: card.taskId)
        case .planAuto: Approval(.claudePlan(card: card.id, choice: choice, auto: true), of: card.taskId)
        case .planManual: Approval(.claudePlan(card: card.id, choice: choice, auto: false), of: card.taskId)
        default: nil
        }
    }

    var body: some View {
        let mac = place.mac
        let canAct = mac.isConnected && mac.may(.respond)
        let approvals = card.choices.filter { $0.phoneAnswer != .planAuto }.compactMap(approval)
        let withoutAsking = card.choices.filter { $0.phoneAnswer == .planAuto }.compactMap(approval)
        let forTheMac = card.choices.filter { $0.phoneAnswer == nil }
        CardFrame(title: card.isPlan ? "Has a plan for you" : "Asks for permission", icon: card.isPlan ? "list.bullet.clipboard" : "hand.raised") {
            if !card.isPlan {
                AgentBox { CodeText(card.paneText.visible) }
            }
            ProblemText(problem: problem)
            ForEach(approvals) { approval in
                Button { place.decide(.approval(approval)) } label: { Text("\(approval.verb)…").frame(maxWidth: .infinity) }
                    .buttonStyle(.borderedProminent)
                    .disabled(!canAct)
            }
            // The one that gives the agent more stands behind.
            ForEach(withoutAsking) { approval in
                Button { place.decide(.approval(approval)) } label: { Text("\(approval.verb)…").frame(maxWidth: .infinity) }
                    .buttonStyle(.bordered)
                    .disabled(!canAct)
            }
            ForEach(card.choices.filter { $0.phoneAnswer == .planRevise }, id: \.key) { choice in
                CardButton(title: "Keep planning", problem: $problem) { () async throws(Problem) in try await mac.revise(card, with: choice) }.disabled(!canAct)
            }
            if !card.isPlan || !card.choices.contains(where: { $0.phoneAnswer == .planRevise }) {
                CardButton(title: "Reject", role: .destructive, problem: $problem) { () async throws(Problem) in try await mac.reject(card) }.disabled(!canAct)
            }
            if !forTheMac.isEmpty {
                Text("Only on your computer").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                AgentBox { ForEach(forTheMac, id: \.key) { Text("• \($0.label.visible)").font(.footnote) } }
            }
        }
    }
}

private struct PermissionView: View {
    let card: PermissionCard
    let place: Place
    @State private var problem: Problem?

    var body: some View {
        let mac = place.mac
        let reason = Binding { place.reasons[card.id] ?? "" } set: { place.reasons[card.id] = $0 }
        let canAct = mac.isConnected && mac.may(.respond)
        CardFrame(title: "Asks for permission", icon: "hand.raised") {
            AgentBox {
                if let title = card.toolCall.title { Text(title.visible).font(.body.weight(.medium)) }
                if let input = card.toolCall.rawInput { CodeText(input.readable) }
            }
            ProblemText(problem: problem)
            if let option = card.allowance {
                Button { place.decide(.approval(Approval(.permission(card: card.id, option: option), of: card.taskId))) } label: {
                    Text("Allow once…").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .disabled(!canAct)
            }
            if card.rejection != nil {
                if card.allowReason == true {
                    TextField("What should it do instead?", text: reason, axis: .vertical).lineLimit(1...4).textFieldStyle(.roundedBorder)
                }
                CardButton(title: "Reject", role: .destructive, problem: $problem) { () async throws(Problem) in try await mac.reject(card, reason: reason.wrappedValue) }
                    .disabled(!canAct)
            }
            if card.allowance == nil || card.rejection == nil { Text("Do the rest on your computer.").font(.footnote).foregroundStyle(.secondary) }
        }
    }
}

/// A plan of an agent that ended its turn with it.
struct PlanCard: View {
    let plan: TaskPlan
    let task: BoardTask
    let place: Place

    var body: some View {
        CardFrame(title: "Has a plan for you", icon: "list.bullet.clipboard") {
            if let name = plan.name { AgentBox { Text(name.oneLine).font(.subheadline) } }
            Button { place.decide(.approval(Approval(.plan(plan), of: task.id))) } label: { Text("Read and approve…").frame(maxWidth: .infinity) }
                .buttonStyle(.borderedProminent)
                .disabled(!place.mac.isConnected || !place.mac.may(.respond))
            if place.mac.offers("PATCH /tasks/:id/plans/:planId") {
                Button("Edit it…") { place.panel = .plan(PlanEdit(plan, of: task.id)) }
                    .frame(maxWidth: .infinity)
                    .buttonStyle(.bordered)
                    .disabled(!place.mac.isConnected || !place.mac.may(.respond))
            }
            Text("For a new plan, write to the agent.").font(.footnote).foregroundStyle(.secondary)
        }
    }
}

struct PausedCard: View {
    let paused: PausedRecovery
    let task: BoardTask
    let place: Place

    var body: some View {
        CardFrame(title: "Paused after a failure", icon: "pause.circle") {
            if let message = paused.message ?? paused.cause { AgentBox { Text(message.visible).font(.callout) } }
            Button { place.decide(.approval(Approval(.resume, of: task.id))) } label: { Text("Go on…").frame(maxWidth: .infinity) }
                .buttonStyle(.borderedProminent)
                .disabled(!place.mac.isConnected || !place.mac.may(.respond))
        }
    }
}

/// The review of a pipeline that a person does.
struct GateCard: View {
    let gate: PipelineGate
    let place: Place

    var body: some View {
        CardFrame(title: "Waits for your review", icon: "person.crop.circle.badge.checkmark") {
            Button { place.decide(.gate(gate)) } label: { Text("Review the work…").frame(maxWidth: .infinity) }
                .buttonStyle(.borderedProminent)
                .disabled(!place.mac.isConnected || !place.mac.may(.respond))
        }
    }
}
