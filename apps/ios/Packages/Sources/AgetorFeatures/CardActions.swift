import AgetorCrypto
import AgetorModels
import AgetorSession
import Foundation

/// The answers to a question card while the user fills them in.
public struct QuestionForm: Sendable, Equatable {
    public struct Answer: Sendable, Equatable {
        /// Which options are picked.
        public var picks: Set<Int> = []
        public var words = ""
    }

    public let card: QuestionCard
    public var answers: [Answer]

    public init(_ card: QuestionCard) {
        self.card = card
        answers = card.questions.map { _ in Answer() }
    }

    /// OpenCode and Antigravity ask with a form, whose fields say themselves whether they take words. The others always do.
    private var isForm: Bool { card.source == .opencode || card.source == .antigravity }

    public func takesWords(_ question: Int) -> Bool { !isForm || card.questions[question].allowCustom == true }

    public mutating func pick(_ option: Int, of question: Int) {
        let isPicked = answers[question].picks.contains(option)
        if card.questions[question].multiSelect != true { answers[question].picks = [] }
        if isPicked { answers[question].picks.remove(option) } else { answers[question].picks.insert(option) }
    }

    private func words(_ question: Int) -> String? {
        let words = answers[question].words.trimmingCharacters(in: .whitespacesAndNewlines)
        return takesWords(question) && !words.isEmpty ? words : nil
    }

    public var isComplete: Bool { answers.indices.allSatisfy { !answers[$0].picks.isEmpty || words($0) != nil } }

    /// Declining is an answer that the agent goes on with. Claude's own questions take none.
    public var canSkip: Bool {
        switch card.source {
        case .cursor, .opencode, .antigravity, .crew: true
        default: false
        }
    }

    /// The body of `POST /ask-questions/:id/answer`, as the desktop app writes it (`askCardAnswerBody` in RunPanel.tsx).
    var body: JSONValue {
        let entries = card.questions.indices.map { index -> JSONValue in
            let picked = answers[index].picks.sorted().map { card.questions[index].options[$0] }
            let ids = picked.compactMap(\.id).filter { !$0.isEmpty }
            var entry: JSONObject = ["selected": .array(isForm ? [] : picked.map { .string($0.label) })]
            if isForm || card.source == .cursor, !picked.isEmpty, ids.count == picked.count {
                entry["selectedOptionIds"] = .array(ids.map { .string($0) })
            }
            if let words = words(index) { entry["custom"] = .string(words) }
            return .object(entry)
        }
        return ["answers": .array(entries)]
    }
}

extension MacModel {
    /// Answers a card. The Mac says `ok: false` for one that somebody else answered in the meantime.
    private func answer(_ path: String, _ body: JSONValue, content: Bool = false) async throws(Problem) {
        defer { refresh([.pending, .tasks]) }
        let response = try await send(.change(.post, path, body: body), content: content)
        guard (try? response.json())?["ok"] != false else { throw .changed }
    }

    /// Whether text for this task needs the unlock window. A hidden step isn't in the lists: then the Mac says so when it is sent.
    func takesUnlock(_ task: String) -> Bool { tasks[task]?.phone?.runsWithoutAsking ?? false }

    public func answer(_ form: QuestionForm) async throws(Problem) {
        try await answer("/ask-questions/\(form.card.id)/answer", form.body, content: takesUnlock(form.card.taskId))
    }

    public func skip(_ card: QuestionCard) async throws(Problem) { try await answer("/ask-questions/\(card.id)/answer", ["skip": true]) }

    /// "No, and tell the agent": back to the plan, without a signature.
    public func revise(_ card: PromptCard, with choice: PromptChoice) async throws(Problem) {
        try await answer("/tmux-prompts/\(card.id)/answer", ["key": .string(choice.key)], content: takesUnlock(card.taskId))
    }

    public func reject(_ card: PromptCard) async throws(Problem) {
        let choice = card.choices.first { $0.phoneAnswer == .reject }
        try await answer("/tmux-prompts/\(card.id)/answer", choice.map { ["key": .string($0.key)] } ?? ["reject": true])
    }

    /// `reason`: what the agent should do instead, where it takes one.
    public func reject(_ card: PermissionCard, reason: String = "") async throws(Problem) {
        guard let option = card.rejection else { throw .refused(code: "not-remote", message: "") }
        let words = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        var body: JSONObject = ["optionId": .string(option.optionId)]
        if !words.isEmpty, card.allowReason == true { body["message"] = .string(words) }
        try await answer("/fx-permissions/\(card.id)/answer", .object(body), content: body["message"] != nil && takesUnlock(card.taskId))
    }

    public func dismiss(_ action: ProjectAction, of project: Project) async throws(Problem) {
        defer { refresh([.projects]) }
        try await send(.change(.post, "/crews/\(project.id)/actions/\(action.id)", body: ["allow": false]))
    }
}

extension PermissionCard {
    private func option(_ kinds: Set<String>) -> PermissionOption? { options.first { kinds.contains(($0.kind ?? $0.optionId).lowercased()) } }

    /// Allowing it from now on is not offered: that is done on the Mac.
    public var allowance: PermissionOption? { option(["allow_once", "once"]) }
    public var rejection: PermissionOption? { option(["reject_once", "reject"]) }
}
