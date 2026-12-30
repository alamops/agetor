import AgetorCrypto
import AgetorModels
import AgetorSession
import Foundation
import Observation

/// The sheet of something to approve, or of a pipeline's review.
@MainActor @Observable public final class DecisionModel {
    public enum Subject: Sendable, Equatable {
        case approval(Approval)
        case gate(PipelineGate)

        var target: DecisionTarget {
            switch self {
            case .approval(let approval): approval.target
            case .gate(let gate): .gate(taskId: gate.taskId, stepId: gate.stepId, seq: gate.seq)
            }
        }
    }

    public enum Phase: Sendable, Equatable {
        case loading, ready, sending, done
        /// It is over: answered on the Mac or elsewhere, or withdrawn.
        case gone
    }

    public let subject: Subject
    public private(set) var phase = Phase.loading
    /// What the Mac wants shown. The sheet draws this and nothing else as the thing to approve.
    public private(set) var content: DecisionContent?
    public private(set) var problem: Problem?
    /// Set by the sheet once the end of the content has been on screen, which is at once when all of it fits.
    public var hasSeenEnd = false

    /// What the user writes to a review.
    public var comment = ""
    /// The steps that the user picked to come next, where a review leads to several.
    public private(set) var picked: Set<String> = []

    @ObservationIgnored public let mac: MacModel
    @ObservationIgnored private var challenge: Challenge?
    /// The Mac asked for the unlock window where the app knew of no need for it.
    @ObservationIgnored private var needsUnlock = false

    public init(_ subject: Subject, on mac: MacModel) {
        self.subject = subject
        self.mac = mac
    }

    /// The task that acts, when it is on the board.
    public var task: BoardTask? { mac.tasks[subject.target.taskId] }

    public func load() async {
        phase = .loading
        do {
            let challenge = try await mac.client.challenge(subject.target)
            let content = try DecisionContent(challenge.content)
            if content != self.content { (hasSeenEnd, picked) = (false, []) }
            self.challenge = challenge
            self.content = content
            phase = .ready
        } catch {
            let problem = Problem(error)
            if problem == .changed {
                phase = .gone
            } else {
                self.problem = problem
                phase = content == nil ? .loading : .ready
            }
        }
    }

    private var level: RemoteLevel { if case .approval(let approval) = subject { approval.level(task) } else { .respond } }
    private var raises: Bool { if case .approval(let approval) = subject { approval.raises(task) } else { false } }

    /// Why the yes can't be given from this phone, or nil.
    public var obstacle: String? {
        if !mac.may(level) { return "This phone may only \(mac.may(.respond) ? "answer" : "watch"). Do this on your computer." }
        return nil
    }

    public func pick(_ step: String) {
        guard let pick = content?.pick, pick.steps.contains(where: { $0.id == step }) else { return }
        if pick.several { picked.formSymmetricDifference([step]) } else { picked = [step] }
    }

    public var lacksPick: Bool { content?.pick != nil && picked.isEmpty }

    /// Whether the content may be agreed to. A review may lack what comes next still.
    public var mayApprove: Bool {
        // What an agent asks for can be longer than the screen, with the part that matters at its end.
        phase == .ready && content != nil && obstacle == nil && hasSeenEnd && !lacksPick
    }

    /// The Mac takes no work back without a word of what to change.
    public var mayReturn: Bool { phase == .ready && obstacle == nil && !comment.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    public func approve() async {
        guard mayApprove, case .approval(let approval) = subject else { return }
        var unlocked = raises
        if case .editedPlan = approval.kind { unlocked = task?.phone?.runsWithoutAsking ?? true }
        await decide(approval.decision, for: approval.request, reason: "\(approval.reason) “\((task?.title ?? "this task").oneLine)”", unlocked: unlocked)
    }

    /// Hands the pipeline on, or back to the steps before with what is to change.
    public func review(accept: Bool) async {
        guard accept ? mayApprove : mayReturn, case .gate(let gate) = subject else { return }
        let comment = comment.trimmingCharacters(in: .whitespacesAndNewlines)
        let words = comment.isEmpty ? nil : comment
        let decision: Decision = accept ? .accept : .return
        var body: JSONObject = ["stepId": .string(gate.stepId), "seq": JSONValue(gate.seq), "decision": .string(decision.rawValue)]
        if let words { body["comment"] = .string(words) }
        let steps = accept ? content?.pick?.steps.map(\.id).filter(picked.contains) : nil
        if let steps { body["nextStepIds"] = .array(steps.map { .string($0) }) }
        await decide(
            decision, comment: words, nextSteps: steps, for: .change(.post, "/tasks/\(gate.taskId)/pipeline/review", body: .object(body)),
            reason: "\(accept ? "Accept" : "Return") the work of “\(gate.taskTitle.oneLine)”", unlocked: false)
    }

    private func decide(_ decision: Decision, comment: String? = nil, nextSteps: [String]? = nil, for request: Request, reason: String, unlocked: Bool) async {
        guard phase == .ready, let challenge, let content else { return }
        problem = nil
        phase = .sending
        do throws(Problem) {
            let response = try await mac.sign(
                decision, comment: comment, nextSteps: nextSteps, on: challenge, shown: content.bytes, for: request, reason: reason, unlocked: unlocked || needsUnlock)
            // A card that was answered elsewhere in the meantime is no error for the Mac.
            guard (try? response.json())?["ok"] != false else { throw Problem.changed }
            phase = .done
            mac.refresh([.pending, .tasks, .projects])
        } catch {
            if case .refused("unlock", _) = error { needsUnlock = true }
            // The challenge is used up, or belongs to a session that ended.
            await load()
            problem = error.text == nil ? nil : error
        }
    }
}

extension DecisionTarget {
    var taskId: String {
        switch self {
        case .plan(let task, _), .planEdit(let task, _, _), .claudePlan(let task, _, _), .tmuxCard(let task, _), .fxPermission(let task, _),
            .gate(let task, _, _), .fxResume(let task), .crewAction(let task, _, _), .crewOutside(let task, _, _), .taskStart(let task):
            task
        }
    }
}
