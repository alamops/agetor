import AgetorCrypto
import AgetorModels
import AgetorSession
import AgetorStore
import Foundation
import Observation

/// One paired Mac on screen: the connection, the lists of all its tasks, and what this phone may do there.
@MainActor @Observable public final class MacModel: Identifiable {
    public nonisolated let id: String
    public private(set) var record: MacRecord
    public private(set) var status = LinkStatus.stopped
    public private(set) var latency: Duration?
    /// Until when content reaches tasks that run without asking, by this phone's clock.
    public private(set) var unlockedUntil: Date?
    public private(set) var tasks: [String: BoardTask] = [:]
    public private(set) var projects: [Project] = []
    public private(set) var inbox = Inbox(tasks: [:], pending: PendingInbox(cards: [], gates: []), projects: [])
    /// The Mac's clock, by which the app says how long ago something was.
    public var now: Date { .now + clockOffset }
    private var clockOffset: TimeInterval = 0
    /// Whether the chat of an orchestrator shows its tool calls. A setting of the app.
    public internal(set) var showsToolCalls = false
    /// Whether the lists came from the Mac since the app came on screen, and are not what the phone kept.
    public private(set) var isCurrent = false
    /// The Mac's activity log is not the one that this phone saw last, continued.
    public internal(set) var historyChanged = false

    /// What it has set up besides its projects.
    @ObservationIgnored public private(set) lazy var library = Library(self)
    /// The calls that the Mac takes from this phone. An older one doesn't know them all, and each level has more.
    private var offered: Set<String> = []

    @ObservationIgnored let client: any MacClient
    @ObservationIgnored let store: Store
    @ObservationIgnored private let feed: Feed
    @ObservationIgnored private let signer: @Sendable (String) throws -> any SigningKey
    @ObservationIgnored private var pending = PendingInbox(cards: [], gates: [])
    @ObservationIgnored private var listening: Task<Void, Never>?
    @ObservationIgnored private var reading: Task<Void, Never>?
    @ObservationIgnored private var locking: Task<Void, Never>?
    @ObservationIgnored private var stale: Set<List> = []
    /// The open tasks, by their models: one can be on screen twice for a moment.
    @ObservationIgnored var watchers: [ObjectIdentifier: Watcher] = [:]
    /// Lists that couldn't be read. They are as old as before.
    @ObservationIgnored private var failed: Set<List> = []

    struct Watcher {
        let task: String
        /// What to do when something happened to it.
        let changed: @MainActor () -> Void
    }
    /// Called for each new session.
    @ObservationIgnored public var onSession: (@MainActor () -> Void)?
    /// Called when lists were read and all of them are the Mac's.
    @ObservationIgnored public var onLists: (@MainActor () -> Void)?
    /// Called once, when the Mac says that it removed this phone.
    @ObservationIgnored public var onRemoval: (@MainActor () -> Void)?

    enum List: CaseIterable { case tasks, pending, projects }

    /// `signer` gives the approve key, with what its Face ID prompt says.
    public init(record: MacRecord, client: any MacClient, store: Store, signer: @escaping @Sendable (String) throws -> any SigningKey) {
        id = record.id
        self.record = record
        self.client = client
        self.store = store
        self.signer = signer
        feed = Feed(client: client, store: store, mac: record.id)
    }

    // MARK: On and off screen

    /// Shows what the phone kept, then connects.
    public func open() async {
        if listening == nil {
            let lists = await feed.kept()
            if !isCurrent {
                (tasks, pending, projects) = (lists.tasks, lists.pending, lists.projects)
                sort()
            }
            listening = listening ?? Task { [weak self, updates = client.updates] in
                for await update in updates { await self?.take(update) }
            }
        }
        await client.start()
    }

    /// The app went off screen: calls on their way get a moment to finish.
    public func close(finishing limit: Duration = .seconds(5)) async {
        await feed.keepTasks()
        await client.stop(finishing: limit)
        isCurrent = false
    }

    private func take(_ update: LinkUpdate) async {
        switch update {
        case .status(let new):
            status = new
            if new != .connected { latency = nil }
            switch new {
            case .macOffline(let since):
                record.lastSeen = since
                await keepRecord()
            case .removed:
                onRemoval?()
                onRemoval = nil
            default: break
            }
        case .latency(let time): latency = time
        case .hello(let hello):
            if !record.continues(with: hello.auditHead) { historyChanged = true }
            record.auditHead = hello.auditHead
            offered = Set(hello.routes.map { "\($0.method.rawValue) \($0.route)" })
            record.level = hello.level
            if !hello.macName.isEmpty { record.name = hello.macName }
            record.lastSeen = .now
            clockOffset = Date(milliseconds: hello.clock).timeIntervalSinceNow
            await keepRecord()
            onSession?()
            refreshAll()
        case .change(let json):
            guard let event = try? GlobalEvent(json: json) else { return }
            switch event {
            case .tasksChanged: refresh([.tasks])
            case .interaction(let task, let parent, _, _):
                refresh([.pending])
                changed(task, parent)
            // A review of a pipeline is no card, so the Mac tells of it with the pipeline.
            case .task(let id, let parent, let kind):
                refresh(kind == "pipeline" || parent != nil ? [.tasks, .pending] : [.tasks])
                changed(id, parent)
            case .project: refresh([.projects])
            case .other: break
            }
        case .changesMissed: refreshAll()
        case .unlocked(let until): unlocked(until: until.map { Date(milliseconds: $0) - clockOffset })
        case .complaint: break
        }
    }

    private func changed(_ ids: String?...) {
        for watcher in watchers.values where ids.contains(watcher.task) { watcher.changed() }
    }

    private func refreshAll() {
        refresh(Set(List.allCases))
        for watcher in watchers.values { watcher.changed() }
    }

    private func keepRecord() async { try? await store.save(record) }

    // MARK: The lists

    /// Reads lists again. Changes that come while one is read are read together after it.
    func refresh(_ lists: Set<List>) {
        stale.formUnion(lists)
        guard reading == nil else { return }
        reading = Task {
            defer { reading = nil }
            var failures = 0
            while let next = List.allCases.first(where: stale.contains) {
                stale.remove(next)
                do {
                    switch next {
                    case .tasks:
                        let before = tasks
                        tasks = try await feed.readTasks()
                        for watcher in watchers.values where tasks[watcher.task] != before[watcher.task] { watcher.changed() }
                    case .pending: pending = try await feed.readPending()
                    case .projects: projects = try await feed.readProjects()
                    }
                    failures = 0
                    failed.remove(next)
                    if stale.isEmpty, failed.isEmpty { isCurrent = true }
                    sort()
                    if isCurrent, stale.isEmpty { onLists?() }
                } catch {
                    // Without a connection the next one reads everything again.
                    guard error is APIError || error is ParseError, failures < 4 else {
                        failed.insert(next)
                        continue
                    }
                    failures += 1
                    stale.insert(next)
                    try? await Task.sleep(for: .seconds(failures))
                }
            }
        }
    }

    /// Pull to refresh.
    public func refresh() async {
        refreshAll()
        await reading?.value
    }

    private func sort() { inbox = Inbox(tasks: tasks, pending: pending, projects: projects) }

    public func cards(of task: String) -> [InteractionCard] {
        pending.cards.filter { $0.parentTaskId == task || $0.card.taskId == task }.map(\.card)
    }

    /// The tasks that the user put away, the newest first. The board doesn't hold them.
    public func archivedTasks() async throws(Problem) -> [BoardTask] {
        do {
            let items = try await client.call(.get("/tasks", query: "archived=only")).json().arrayValue ?? []
            return items.compactMap { try? BoardTask(json: $0) }.filter { $0.pipelineParentId == nil && $0.crewLeadOf == nil }
                .sorted { ($0.archivedAt ?? 0, $0.id) > ($1.archivedAt ?? 0, $1.id) }
        } catch { throw Problem(error) }
    }

    public func gates(of task: String) -> [PipelineGate] { pending.gates.filter { $0.taskId == task } }

    /// Whether a task still wants what a notification of this kind said: an answer, or that the user sees how it ended.
    func waits(_ id: String, after kind: String) -> Bool {
        if !cards(of: id).isEmpty || inbox.needsYou.contains(where: { $0.taskId == id }) { return true }
        guard kind != "waiting", kind != "blocked", let task = tasks[id] else { return false }
        return task.unread == true
    }

    /// Also of an orchestrator's chat, which is in no project's list of tasks and so has no `crewId`.
    public func project(of task: BoardTask) -> Project? { (task.crewId ?? task.crewLeadOf).flatMap { id in projects.first { $0.id == id } } }

    // MARK: What this phone may do

    /// While the Mac is away nothing is offered: what the app shows then is what it kept.
    public var isConnected: Bool { status == .connected }

    public func may(_ level: RemoteLevel) -> Bool { record.level.rank >= level.rank }

    /// Whether the Mac takes this call from this phone, as it names its routes: `POST /tasks/:id/start`. Never while it is away.
    public func offers(_ route: String) -> Bool { offered.contains(route) }

    func unlocked(until: Date?) {
        locking?.cancel()
        unlockedUntil = until
        guard let until else { return }
        locking = Task { [weak self] in
            try? await Task.sleep(for: .seconds(max(0, until.timeIntervalSinceNow)))
            guard !Task.isCancelled else { return }
            self?.unlockedUntil = nil
        }
    }

    public var isUnlocked: Bool { unlockedUntil.map { $0 > .now } ?? false }

    /// One Face ID, for ten minutes at most.
    public func unlock() async throws(Problem) {
        do { try await client.unlock(with: try signer("Unlock writing to tasks that run without asking, and their browsers, and terminals on \(record.name)")) } catch { throw Problem(error) }
        // The exact time comes with the updates, a moment later.
        if !isUnlocked { unlocked(until: .now + 570) }
    }

    public func lock() async { await client.lock() }

    /// Sends a call. `content`: it is text that an agent acts on, so a task that runs without asking takes the unlock window for it.
    @discardableResult
    func send(_ request: Request, content needsUnlock: Bool = false) async throws(Problem) -> Response {
        do {
            if needsUnlock, !isUnlocked { try await unlock() }
            do { return try await client.call(request) } catch let error as APIError where error.code == "unlock" {
                // The Mac asks for more than the app knew, or the window just closed.
                try await unlock()
                return try await client.call(request)
            }
        } catch {
            throw Problem(error)
        }
    }

    /// Sends a call with the user's signature over what the screen showed.
    @discardableResult
    func sign(_ decision: Decision, comment: String? = nil, nextSteps: [String]? = nil, on challenge: Challenge, shown: Bytes, for request: Request, reason: String, unlocked: Bool)
        async throws(Problem) -> Response
    {
        do {
            if unlocked, !isUnlocked { try await unlock() }
            let signed = try await client.decide(decision, comment: comment, nextSteps: nextSteps, on: challenge, shown: shown, for: request, with: try signer(reason))
            return try await client.call(signed)
        } catch {
            // The window is over, whatever the app thought: the next try opens a new one.
            if (error as? APIError)?.code == "unlock" { self.unlocked(until: nil) }
            throw Problem(error)
        }
    }

    /// Something was changed whose lists don't say so by themselves in every case.
    func changed() { refresh([.tasks, .projects]) }
}

extension RemoteLevel {
    public var rank: Int {
        switch self {
        case .observe: 0
        case .respond: 1
        case .operate: 2
        case .configure: 3
        }
    }
}

/// The badge on top of the inbox.
extension MacModel {
    public var badge: String {
        switch status {
        case .connected:
            if let latency { "Relayed · \(Int((latency / .milliseconds(1)).rounded())) ms" } else { "Relayed" }
        case .connecting: "Reconnecting"
        case .macOffline(let since): "Offline since \(Self.time(since))"
        case .unanswered: "Your computer doesn't answer this phone"
        case .updateMac: "Update Agetor on your computer"
        case .updateApp: "Update the app"
        case .removed: "This computer removed this phone"
        case .stopped: "Not connected"
        }
    }

    static func time(_ date: Date) -> String {
        Calendar.current.isDateInToday(date)
            ? date.formatted(date: .omitted, time: .shortened) : date.formatted(date: .abbreviated, time: .shortened)
    }
}
