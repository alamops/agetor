import AgetorCrypto
import AgetorModels
import AgetorSession

/// What the user does with a whole task: run it, put it away, move it, and in a pipeline go on where it stopped.
extension TaskModel {
    /// A task of its own, on a Mac that takes this call from this phone.
    private func may(_ route: String) -> Bool { mac.offers(route) && task.map { $0.pipelineParentId == nil && $0.crewLeadOf == nil } ?? false }

    private var isOver: Bool { task?.archivedAt != nil }
    private var isActive: Bool { task?.column == .running || task?.column == .blocked }

    public var canRun: Bool {
        guard may("POST /tasks/:id/start"), let task, !isOver, !isActive, task.crewQueuedAt == nil else { return false }
        return task.isFresh
    }

    /// Why it takes the user's signature to run it: an orchestrator prepared it, and the project asks first.
    public var held: String? { task?.phoneHeld }

    public var canLeaveLine: Bool { may("POST /tasks/:id/unqueue") && task?.crewQueuedAt != nil && !isOver }
    public var canEdit: Bool { may("PATCH /tasks/:id") && !isOver && !isActive && task?.isPipeline == false }
    /// This phone may say which account does it, on which model. An Agent that was chosen for it decides that by itself. While it works the
    /// form says that it has to wait.
    public var canChooseWorker: Bool {
        guard let task, !isOver, task.agentProfile == nil else { return false }
        return task.crewLeadOf == nil ? may("PATCH /tasks/:id") && !task.isPipeline : mac.offers("POST /crews/:id/lead") && mac.may(.operate)
    }
    /// Ended, and nobody has said that it is done.
    public var canMarkDone: Bool {
        guard may("PATCH /tasks/:id"), let task, !isOver, task.column == .review else { return false }
        return !task.isPipeline || task.pipelineRun?.status == .done
    }
    public var canArchive: Bool { may("POST /tasks/:id/archive") && !isOver }
    public var canUnarchive: Bool { may("POST /tasks/:id/unarchive") && isOver }
    public var canDelete: Bool { may("DELETE /tasks/:id") }
    public var canMove: Bool { may("PUT /tasks/:id/project") && !isOver }

    /// Runs one of these, and shows what went wrong.
    @discardableResult
    func act(_ request: Request, content: Bool = false) async -> Bool {
        problem = nil
        defer {
            mac.changed()
            refresh()
        }
        do throws(Problem) {
            try await mac.send(request, content: content)
            return true
        } catch {
            problem = error.text == nil ? nil : error
            return false
        }
    }

    public func run() async { await act(.change(.post, "/tasks/\(id)/start"), content: true) }
    public func leaveLine() async { await act(.change(.post, "/tasks/\(id)/unqueue")) }
    public func markDone() async { await act(.change(.patch, "/tasks/\(id)", body: ["column": "done"]), content: true) }
    public func unarchive() async { await act(.change(.post, "/tasks/\(id)/unarchive")) }
    public func move(to project: Project) async { await act(.change(.put, "/tasks/\(id)/project", body: ["crewId": .string(project.id)]), content: true) }

    /// `losing`: the user knows that it stops, and that what is not committed is lost.
    public func archive(losing: Bool = false) async {
        await act(.change(.post, "/tasks/\(id)/archive", body: losing ? ["force": true, "stopRun": true, "forceWorktree": true] : [:]), content: losing)
    }

    /// Stops it, and deletes its history, its branch and its copy of the code.
    public func delete() async {
        guard await act(.change(.delete, "/tasks/\(id)"), content: true) else { return }
        isDeleted = true
    }

    // MARK: A pipeline

    /// Where a pipeline stands still, with what the user can do about it.
    public struct Stop: Sendable, Equatable, Identifiable {
        public let id: String
        /// The step it is about, or nil for the pipeline.
        public let step: String?
        public let message: String
        public let taskId: String?
        public let canRetry: Bool
        public let canSkip: Bool
    }

    /// The rules of the desktop's pipeline view (`RETRY_BLOCK_KINDS` and `ADVANCE_BLOCK_KINDS` in PipelineRunView.tsx).
    public var stops: [Stop] {
        guard let run = task?.pipelineRun, !isOver else { return [] }
        let retries: Set<String> = ["step-failed", "step-blocked", "step-cap", "profile-missing", "join-incomplete"]
        let skips: Set<String> = ["handoff-missing", "handoff-invalid", "join-incomplete", "step-blocked", "step-failed"]
        let names = Dictionary((run.snapshot?.graph.steps ?? []).map { ($0.id, $0.name) }, uniquingKeysWith: { $1 })
        return run.blocked.enumerated().map { index, block in
            Stop(
                id: "\(index)-\(block.taskId ?? "")-\(block.kind.rawValue)", step: block.stepId.flatMap { names[$0] }, message: block.message, taskId: block.taskId,
                canRetry: may("POST /tasks/:id/pipeline/retry") && retries.contains(block.kind.rawValue),
                canSkip: may("POST /tasks/:id/pipeline/advance") && skips.contains(block.kind.rawValue))
        }
    }

    /// The user stopped it: its steps can go on where they were.
    public var canGoOn: Bool { may("POST /tasks/:id/pipeline/retry") && !isOver && task?.pipelineRun?.status == .cancelled }
    public var canRestart: Bool {
        may("POST /tasks/:id/pipeline/restart") && !isOver && [.done, .cancelled, .blocked, .review].contains(task?.pipelineRun?.status)
    }

    /// Where a stopped pipeline can go on: its steps by id and name.
    public var nextSteps: [Choice] { (task?.pipelineRun?.snapshot?.graph.steps ?? []).map { Choice(id: $0.id, label: $0.name) } }

    public func retry(_ stop: Stop? = nil) async {
        await act(.change(.post, "/tasks/\(id)/pipeline/retry", body: stop?.taskId.map { ["taskId": .string($0)] } ?? [:]), content: true)
    }

    /// From its first step again. What its steps did so far is forgotten.
    public func restart() async { await act(.change(.post, "/tasks/\(id)/pipeline/restart"), content: true) }

    /// Goes on without the step. No `steps` ends the pipeline here. `summary`: what the next one should know.
    public func skip(_ stop: Stop, to steps: [String], summary: String = "") async -> Bool {
        var body: JSONObject = ["nextStepIds": steps.isEmpty ? .null : .array(steps.map { .string($0) })]
        if let task = stop.taskId { body["fromTaskId"] = .string(task) }
        let words = summary.trimmingCharacters(in: .whitespacesAndNewlines)
        if !words.isEmpty { body["handoff"] = ["summary": .string(words)] }
        return await act(.change(.post, "/tasks/\(id)/pipeline/advance", body: .object(body)), content: true)
    }
}
