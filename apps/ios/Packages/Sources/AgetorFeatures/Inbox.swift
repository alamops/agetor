import AgetorModels
import Foundation

/// The home screen: what waits for the user first, by urgency, then what runs, then what is ready for a look.
public struct Inbox: Sendable, Equatable {
    /// In the order of the list.
    public enum Need: Sendable, Equatable {
        case question(QuestionCard)
        /// A plan that Claude asks about.
        case planPrompt(PromptCard)
        /// A plan of an agent that ends its turn with it. The task that wrote it can be a hidden step.
        case plan(TaskPlan, of: String)
        case prompt(PromptCard)
        case permission(PermissionCard)
        /// Something that a project's orchestrator, or a task of it, wants to do.
        case action(ProjectAction, in: Project)
        case gate(PipelineGate)
        case blocked([PipelineBlock])
        /// fx stopped after a failure, and goes on when the user says so.
        case paused(PausedRecovery, of: String)
        /// An orchestrator prepared it, and it waits for the user to run it.
        case prepared
        /// Texts from outside that an orchestrator read, and that wait for the user's trust.
        case outside(Int64, in: Project)

        fileprivate var rank: Int {
            switch self {
            case .question: 0
            case .planPrompt, .plan: 1
            case .prompt, .permission, .action: 2
            case .gate: 3
            case .blocked, .paused: 4
            case .prepared, .outside: 5
            }
        }

        public var ask: String {
            switch self {
            case .question: "Asks a question"
            case .planPrompt, .plan: "Has a plan for you to approve"
            case .prompt: "Asks for permission"
            case .permission(let card): card.toolCall.title.map { "Wants to run: \($0.oneLine)" } ?? "Asks for permission"
            case .action(let action, _): action.title.oneLine
            case .gate: "Waits for your review"
            case .blocked: "Is blocked"
            case .paused: "Paused after a failure"
            case .prepared: "Is ready, and waits for you to run it"
            case .outside(let count, _): count == 1 ? "Read a text from outside that you may trust" : "Read \(count) texts from outside that you may trust"
            }
        }
    }

    public struct Entry: Sendable, Equatable, Identifiable {
        public let id: String
        public let need: Need
        /// The task on the board, which is the pipeline when a hidden step asks.
        public let taskId: String
        public let title: String
        public let since: Date
    }

    public let needsYou: [Entry]
    public let running: [BoardTask]
    public let review: [BoardTask]
    /// Cards that only the Mac can show.
    public let unreadable: Int

    public init(tasks: [String: BoardTask], pending: PendingInbox, projects: [Project]) {
        func title(_ id: String) -> String {
            guard let task = tasks[id] else { return "Task" }
            return task.crewLeadOf.flatMap { lead in projects.first { $0.id == lead }?.name } ?? task.title
        }
        var needs = pending.cards.map { item in
            let need: Need =
                switch item.card {
                case .question(let card): .question(card)
                case .prompt(let card): card.isPlan ? .planPrompt(card) : .prompt(card)
                case .permission(let card): .permission(card)
                }
            return Entry(id: item.id, need: need, taskId: item.parentTaskId, title: title(item.parentTaskId), since: Date(milliseconds: item.card.createdAt))
        }
        needs += pending.gates.map { gate in
            Entry(
                id: "gate-\(gate.taskId)-\(gate.stepId)-\(gate.seq)", need: .gate(gate), taskId: gate.taskId, title: gate.taskTitle,
                since: Date(milliseconds: gate.startedAt))
        }
        for project in projects where project.archivedAt == nil {
            needs += project.actions.map { action in
                Entry(
                    id: "action-\(action.id)", need: .action(action, in: project), taskId: action.taskId, title: project.name,
                    since: Date(milliseconds: action.createdAt))
            }
        }
        for project in projects where project.archivedAt == nil && project.outside > 0 {
            needs.append(
                Entry(
                    id: "outside-\(project.id)", need: .outside(project.outside, in: project), taskId: "", title: project.name,
                    since: Date(milliseconds: project.updatedAt)))
        }
        for task in tasks.values where task.archivedAt == nil {
            // A hidden step is not on the board: its pipeline is.
            let shown = task.pipelineParentId ?? task.id
            guard shown == task.id || tasks[shown]?.archivedAt == nil else { continue }
            let since = Date(milliseconds: task.updatedAt)
            // A plan stays open when the user writes on instead of approving it. Then it is over here, though the task still offers it.
            if let plan = task.planToApprove, plan.runId == task.runId, task.column != .done {
                needs.append(
                    Entry(id: "plan-\(plan.id)", need: .plan(plan, of: task.id), taskId: shown, title: title(shown), since: Date(milliseconds: plan.createdAt)))
            }
            if let run = task.pipelineRun, run.status == .blocked {
                needs.append(Entry(id: "blocked-\(task.id)", need: .blocked(run.blocked), taskId: task.id, title: task.title, since: since))
            }
            if task.isPrepared {
                needs.append(Entry(id: "prepared-\(task.id)", need: .prepared, taskId: task.id, title: task.title, since: since))
            }
            // The Mac keeps the pause until the task has gone on to its end.
            if let paused = task.fxRecovery, task.column != .running {
                needs.append(
                    Entry(
                        id: "paused-\(task.id)", need: .paused(paused, of: task.id), taskId: shown, title: title(shown),
                        since: Date(milliseconds: paused.pausedAt)))
            }
        }
        needsYou = needs.sorted { ($0.need.rank, $0.since, $0.id) < ($1.need.rank, $1.since, $1.id) }
        let waiting = Set(needs.map(\.taskId))
        let others = tasks.values.filter { $0.isOnBoard && !waiting.contains($0.id) }.sorted { ($0.updatedAt, $0.id) > ($1.updatedAt, $1.id) }
        running = others.filter { $0.column == .running }
        review = others.filter { $0.column == .review }
        unreadable = pending.unreadable
    }
}

extension PromptCard {
    /// The card that asks about Claude's plan, which the task itself holds.
    public var isPlan: Bool { choices.contains { [.planAuto, .planManual, .planRevise].contains($0.phoneAnswer) } }
}

extension BoardTask {
    /// It never ran. Afterwards the user writes to its agent, or starts its pipeline again.
    var isFresh: Bool { !hasOpenableRun && runId == nil && pipelineRun?.history.isEmpty != false && pipelineRun?.humanSteps?.isEmpty != false }

    /// An orchestrator made it, and nothing starts it but the user.
    var isPrepared: Bool { crewReason != nil && isFresh && crewQueuedAt == nil && column != .running && column != .blocked && column != .done }

    /// The plan that waits for a yes, when this harness takes it here. Claude's comes as a card.
    public var planToApprove: TaskPlan? {
        guard phone?.planApproval != nil, column != .running else { return nil }
        return plans.last.flatMap { $0.status == .pending ? $0 : nil }
    }
}
