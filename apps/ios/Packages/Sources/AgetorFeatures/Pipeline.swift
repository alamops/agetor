import AgetorModels
import Foundation

/// A pipeline's run, step by step.
public struct PipelineOverview: Sendable, Equatable {
    public enum State: Sendable, Equatable {
        case waiting, running, review, blocked(String), done, failed, cancelled

        public var label: String {
            switch self {
            case .waiting: "Not yet"
            case .running: "Running"
            case .review: "Waits for your review"
            case .blocked: "Blocked"
            case .done: "Done"
            case .failed: "Failed"
            case .cancelled: "Stopped"
            }
        }
    }

    public struct Step: Sendable, Equatable, Identifiable {
        public let id: String
        public let name: String
        /// The harness and its model, or nil for a review by the user.
        public let harness: String?
        public let state: State
        /// The hidden task of its newest round.
        public let taskId: String?
        public let rounds: Int
    }

    public let name: String
    public let status: PipelineRunStatus
    public let steps: [Step]
    /// What keeps it from going on that belongs to no step.
    public let blocks: [String]

    public init?(_ task: BoardTask) {
        guard let run = task.pipelineRun else { return nil }
        name = run.pipelineName
        status = run.status
        blocks = run.blocked.filter { $0.stepId == nil }.map(\.message)
        steps = (run.snapshot?.graph.steps ?? []).map { step in
            let rounds = run.history.filter { $0.stepId == step.id }
            let last = rounds.max { $0.seq < $1.seq }
            let active = run.active.last { $0.stepId == step.id }
            let block = run.blocked.last { $0.stepId == step.id }
            let state: State =
                if let block {
                    .blocked(block.message)
                } else if run.humanSteps?.contains(where: { $0.stepId == step.id }) == true {
                    .review
                } else if active != nil {
                    .running
                } else {
                    switch last?.outcome {
                    case .succeeded, .advancedManually, .returned: .done
                    case .failed: .failed
                    case .cancelled: .cancelled
                    default: last?.endedAt == nil ? .waiting : .done
                    }
                }
            let agent = step.agentProfileId.flatMap { run.snapshot?.profiles[$0] }
            return Step(
                id: step.id, name: step.name, harness: step.type == .human ? nil : agent.map { "\($0.harnessLabel), \($0.model)" } ?? "Agent",
                state: state, taskId: active?.taskId ?? block?.taskId ?? last?.taskId, rounds: rounds.count)
        }
    }
}
