import AgetorCrypto
import AgetorModels
import AgetorSession
import AgetorStore
import Foundation
import Observation

/// A task on screen: its facts, its history, and what the user writes to it.
@MainActor @Observable public final class TaskModel: Identifiable {
    public nonisolated let id: String
    public let mac: MacModel

    /// All of the task. Until it is read, `task` is the row of the board.
    private var full: BoardTask?
    public private(set) var runs: [TaskRun] = []
    public private(set) var transcript = Transcript()
    /// The transcript as the screen shows it: an orchestrator makes one tool call after another, and what comes of them has a row of its own.
    public var rows: [Transcript.Row] { task?.crewLeadOf != nil && !mac.showsToolCalls ? transcript.talk : transcript.rows }
    /// The first of them, without going through all.
    public var firstRow: Transcript.Row.ID? { task?.crewLeadOf != nil && !mac.showsToolCalls ? transcript.firstOfTalk : transcript.rows.first?.id }
    public private(set) var hasOlder = false
    public private(set) var isReadingOlder = false
    public private(set) var git: GitStatus?
    public private(set) var subagents: [Subagent] = []
    /// The hidden tasks of a pipeline.
    public private(set) var steps: [BoardTask] = []
    /// What the user has typed and not sent. The phone keeps it.
    public var text = "" {
        didSet {
            guard text != oldValue else { return }
            if text.isEmpty { draft = nil }
            keepText()
        }
    }
    public private(set) var isSending = false
    /// How often the user wrote to the agent: sending can be over before the screen sees `isSending`.
    public private(set) var sendings = 0
    public internal(set) var problem: Problem?
    /// The task is not on the Mac any more.
    public private(set) var isGone = false

    @ObservationIgnored private var events: [TaskEvent] = []
    @ObservationIgnored private var arrived: [TaskEvent] = []
    /// What arrives is the newest part of the history from scratch.
    @ObservationIgnored private var isReplacing = false
    @ObservationIgnored private var following: Task<Void, Never>?
    @ObservationIgnored private var showing: Task<Void, Never>?
    @ObservationIgnored private var keeping: Task<Void, Never>?
    @ObservationIgnored private var keepingText: Task<Void, Never>?
    @ObservationIgnored private var reading: Task<Void, Never>?
    @ObservationIgnored private var isStale = false
    /// Counts openings and closings: `open` waits a few times, and the user can be gone by then.
    @ObservationIgnored private var visit = 0
    @ObservationIgnored private var isOpen = false
    /// How many screens show it: a task can be on top of itself. A closing can come before its opening, which starts a moment later.
    @ObservationIgnored private var screens = 0
    @ObservationIgnored private var once = Once()
    /// The saved draft that the text came from: it is deleted when the text is sent.
    @ObservationIgnored private var draft: String?
    /// The user deleted it here.
    public internal(set) var isDeleted = false

    private static let pageBytes: Int64 = 256 * 1024

    public init(id: String, on mac: MacModel) {
        self.id = id
        self.mac = mac
    }

    public var task: BoardTask? {
        // The board hears of a change first; a hidden step is not on it.
        guard var row = mac.tasks[id] else { return full }
        guard let full, full.updatedAt >= row.updatedAt else { return row }
        row.queuedInputs = full.queuedInputs
        row.pipelineRun = full.pipelineRun
        return row
    }

    public var status: TaskStatus? { task.map { TaskStatus($0, last: runs.first) } }
    public var cards: [InteractionCard] { mac.cards(of: id) }
    public var pipeline: PipelineOverview? { task.flatMap(PipelineOverview.init) }

    // MARK: On and off screen

    public func open() async {
        screens += 1
        guard screens == 1, !isOpen else { return }
        isOpen = true
        visit += 1
        let visit = visit
        try? await mac.store.open(id, of: mac.id)
        if let kept = try? await mac.store.draft(for: id, of: mac.id), text.isEmpty { text = kept }
        if events.isEmpty { await showKept() }
        guard visit == self.visit else { return }
        let updates = await mac.client.follow(task: id, after: events.last?.event.id, maxBytes: Self.pageBytes)
        let following = Task { [weak self] in
            for await update in updates {
                guard let self else { return }
                take(update)
            }
        }
        // The stream ends on the Mac's side only when nobody reads it any more.
        guard visit == self.visit else { return following.cancel() }
        self.following = following
        mac.watchers[ObjectIdentifier(self)] = MacModel.Watcher(task: id) { [weak self] in self?.refresh() }
        refresh()
        await markSeen()
    }

    public func close() {
        screens -= 1
        guard screens == 0, isOpen else { return }
        isOpen = false
        visit += 1
        following?.cancel()
        following = nil
        mac.watchers[ObjectIdentifier(self)] = nil
        show()
        Task { await markSeen() }
    }

    private func showKept() async {
        let kept = (try? await mac.store.events(of: id, of: mac.id)) ?? []
        let (events, transcript) = await Self.read(kept.map(\.body))
        guard self.events.isEmpty, arrived.isEmpty else { return }
        self.events = events
        self.transcript = transcript
        // Whether there is more the Mac says when it is asked.
        hasOlder = !events.isEmpty
        if let body = try? await mac.store.part("task", of: id, of: mac.id), full == nil {
            full = try? BoardTask(json: try JSONValue(content: String(decoding: body, as: UTF8.self)))
        }
    }

    private nonisolated static func read(_ bodies: [Bytes]) async -> ([TaskEvent], Transcript) {
        let events = bodies.compactMap { try? TaskEvent(stored: $0) }
        return (events, Transcript(events))
    }

    // MARK: The history

    private func take(_ update: TaskUpdate) {
        switch update {
        case .meta(let meta):
            show()
            guard meta.resumedAfter == nil else { return }
            isReplacing = true
            hasOlder = meta.hasMore
            // An empty history has no event to wait for.
            if meta.earliestId == nil { show() }
        case .event(let message):
            arrived.append(TaskEvent(message))
            // Many come at once, and the screen is drawn once for them.
            showing = showing ?? Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(60))
                guard !Task.isCancelled else { return }
                self?.show()
            }
        }
    }

    private func show() {
        showing?.cancel()
        showing = nil
        guard isReplacing || !arrived.isEmpty else { return }
        let new = arrived
        let replacing = isReplacing
        arrived = []
        isReplacing = false
        if replacing {
            events = new
            transcript = Transcript(new)
        } else {
            for event in new {
                // A call that is rewritten where it is.
                if let id = event.event.id, id <= events.last?.event.id ?? -1 {
                    if let index = events.firstIndex(where: { $0.event.id == id }) { events[index] = event }
                } else {
                    events.append(event)
                }
                transcript.add(event)
            }
        }
        keep(new, replacing: replacing)
    }

    private func keep(_ new: [TaskEvent], replacing: Bool) {
        keeping = Task { [id, store = mac.store, mac = mac.id, before = keeping] in
            await before?.value
            let rows = new.compactMap { event in event.event.id.flatMap { id in (try? event.stored()).map { (id: id, body: $0) } } }
            try? await store.save(events: rows, replacing: replacing, of: id, of: mac)
        }
    }

    /// Reads what came before, when the user scrolls up to it: page by page until there is something new to see. A page can hold only what
    /// is not shown, such as the work of subagents or an orchestrator's tool calls.
    public func readOlder() async {
        guard hasOlder, !isReadingOlder, mac.isConnected else { return }
        isReadingOlder = true
        defer { isReadingOlder = false }
        let first = firstRow
        // A page may have nothing to show. Whoever left doesn't wait for more.
        while hasOlder, firstRow == first, await readPage(), isOpen {}
    }

    private func readPage() async -> Bool {
        guard let first = events.first?.event.id else { return false }
        do {
            let response = try await mac.client.call(.get("/tasks/\(id)/events/page", query: "beforeId=\(first)&maxBytes=\(Self.pageBytes)"))
            let page = try EventPage(json: try response.json())
            // The history was replaced while this was on its way.
            guard events.first?.event.id == first else { return false }
            events = page.events + events
            transcript = Transcript(events)
            hasOlder = page.hasMore && !page.events.isEmpty
            keep(page.events, replacing: false)
            return true
        } catch {
            if !Task.isCancelled { problem = Problem(error) }
            return false
        }
    }

    /// All of a tool's result that came cut.
    public func fullOutput(of truncation: Truncation) async throws(Problem) -> String {
        do {
            let json = try await mac.client.call(.get("/tasks/\(id)/events/\(truncation.eventId)")).json()
            guard let data = json["data"]?.stringValue else { throw Problem.unexpected }
            return Transcript.output(of: data)
        } catch {
            throw Problem(error)
        }
    }

    // MARK: The facts

    /// Reads the facts again. Changes that come meanwhile are read together after it.
    public func refresh() {
        isStale = true
        guard reading == nil else { return }
        reading = Task {
            defer { reading = nil }
            while isStale {
                isStale = false
                do { try await readFacts() } catch let error as APIError where error.status == 404 { isGone = true } catch {}
            }
        }
    }

    private func readFacts() async throws {
        let client = mac.client
        let response = try await client.call(.get("/tasks/\(id)"))
        let task = try BoardTask(json: try response.json())
        full = task
        isGone = false
        try? await mac.store.save(response.body, as: "task", of: id, of: mac.id)
        if task.isPipeline {
            steps = try PipelineTasks(json: try await client.call(.get("/tasks/\(id)/pipeline")).json()).steps
        } else {
            runs = try TaskRun.list(json: try await client.call(.get("/tasks/\(id)/runs")).json())
        }
        if task.runningSubagents ?? 0 > 0 || !subagents.isEmpty { try await readSubagents() }
        // What arrived while the user looks at it is read too.
        if isOpen { await markSeen() }
    }

    public func readSubagents() async throws {
        subagents = try Subagent.list(json: try await mac.client.call(.get("/tasks/\(id)/subagents")).json())
    }

    /// Runs Git on the Mac, so only when the user looks at it.
    public func readGit() async {
        git = try? GitStatus(json: try await mac.client.call(.get("/tasks/\(id)/git-status")).json())
    }

    public func markSeen() async {
        guard task?.unread == true, mac.may(.respond) else { return }
        _ = try? await mac.client.call(.change(.post, "/tasks/\(id)/seen"))
    }

    // MARK: Stop

    public var canStop: Bool {
        guard mac.isConnected, mac.may(.respond), let task else { return false }
        return task.isPipeline ? [.running, .blocked, .review].contains(task.pipelineRun?.status) : runs.first?.status == .running
    }

    /// Never asks for anything first.
    public func stop() async {
        let path = task?.isPipeline == true ? "/tasks/\(id)/pipeline/cancel" : runs.first.map { "/runs/\($0.id)/cancel" }
        guard let path else { return }
        do throws(Problem) { try await mac.send(.change(.post, path)) } catch { problem = error }
        refresh()
    }

    // MARK: Writing

    private var words: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// A line that runs on the Mac without the agent in between.
    private var isCommand: Bool { (words.hasPrefix("!") || words.hasPrefix("/")) && task?.phone?.runsCommandLines != false }

    /// Why the text can't be sent, or nil.
    public var obstacle: String? {
        guard let task else { return nil }
        if !mac.may(.respond) { return "This phone may only watch." }
        if task.archivedAt != nil { return "This task is archived." }
        if task.isPipeline { return "Open a step to write to its agent." }
        if runs.isEmpty, task.runId == nil, task.crewLeadOf == nil { return canRun ? "Run this task first. You can save this as a draft." : "This task didn't run yet. You can save this as a draft." }
        if isCommand, !mac.may(.operate) {
            return "A line that starts with ! or / runs as a command on your computer. This phone may not send one."
        }
        return nil
    }

    public var canSend: Bool { !words.isEmpty && !isSending && obstacle == nil && mac.isConnected }
    public var canSaveDraft: Bool { !words.isEmpty && !isSending && mac.may(.respond) && mac.isConnected && task?.archivedAt == nil }

    private var takesUnlock: Bool { (task?.phone?.runsWithoutAsking ?? true) || isCommand }

    public func send() async {
        guard canSend else { return }
        sendings += 1
        guard let run = runs.first?.id ?? task?.runId else { return await startChat() }
        await write { (words) throws(Problem) in
            let response = try await mac.send(
                once.again(.change(.post, "/runs/\(run)/input", body: ["line": .string(words), "typed": true])), content: takesUnlock)
            let answer = try? response.json()
            guard answer?["delivered"] != false else { throw .refused(code: "", message: answer?["reason"]?.stringValue ?? "it was not delivered") }
            if let draft { _ = try? await mac.send(.change(.delete, "/tasks/\(id)/backlog/\(draft)")) }
        }
    }

    /// The first message to a project's orchestrator starts its session.
    private func startChat() async {
        guard let project = task?.crewLeadOf else { return }
        await write { (words) throws(Problem) in
            try await mac.send(once.again(.change(.post, "/crews/\(project)/messages", body: ["text": .string(words), "typed": true])), content: true)
        }
        mac.changed()
    }

    public func saveDraft() async {
        guard canSaveDraft else { return }
        await write { (words) throws(Problem) in
            try await mac.send(once.again(.change(.post, "/tasks/\(id)/backlog", body: ["text": .string(words)])), content: takesUnlock)
        }
    }

    /// What the user typed stays until the Mac has it.
    private func write(_ send: (String) async throws(Problem) -> Void) async {
        let sent = text
        isSending = true
        problem = nil
        defer { isSending = false }
        do {
            try await send(words)
            once.settle()
            if text == sent { text = "" }
            draft = nil
        } catch {
            once.settle(error)
            problem = error.text == nil ? nil : error
        }
        refresh()
    }

    /// Takes a saved draft into the text field.
    public func use(_ saved: SavedDraft) {
        text = saved.text
        draft = saved.id
    }

    public func delete(_ saved: SavedDraft) async {
        do throws(Problem) { try await mac.send(.change(.delete, "/tasks/\(id)/backlog/\(saved.id)")) } catch { problem = error }
        refresh()
    }

    private func keepText() {
        let text = text
        // The newest text wins, however fast the user types.
        keepingText = Task { [store = mac.store, id, mac = mac.id, before = keepingText] in
            await before?.value
            guard !Task.isCancelled else { return }
            try? await store.save(draft: text, for: id, of: mac)
        }
    }

    public func clearProblem() { problem = nil }

    // MARK: Files

    public struct Preview: Sendable, Equatable {
        public let type: String
        public let bytes: Bytes
    }

    /// The picture or text of a file of the task. What the phone kept is only for when the Mac isn't there: the file may have changed.
    public func preview(_ path: String) async throws(Problem) -> Preview {
        let name = "file \(path)"
        do {
            let response = try await mac.client.call(.get("/tasks/\(id)/files/preview", query: "path=\(path.escapedForQuery)"))
            let preview = Preview(type: response.contentType, bytes: response.body)
            try? await mac.store.save(Bytes(preview.type.utf8) + [0] + preview.bytes, as: name, of: id, of: mac.id)
            return preview
        } catch {
            guard !(error is APIError), let kept = try? await mac.store.part(name, of: id, of: mac.id), let end = kept.firstIndex(of: 0) else {
                throw Problem(error)
            }
            return Preview(type: String(decoding: kept[..<end], as: UTF8.self), bytes: Bytes(kept[(end + 1)...]))
        }
    }
}

extension String {
    var escapedForQuery: String {
        let plain = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~/")
        return addingPercentEncoding(withAllowedCharacters: plain) ?? ""
    }
}
