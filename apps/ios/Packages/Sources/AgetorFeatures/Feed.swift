import AgetorCrypto
import AgetorModels
import AgetorSession
import AgetorStore

/// The lists of one Mac: read from it, or from what the phone kept of the last time. Off the main thread, because a board can be large.
actor Feed {
    struct Lists: Sendable {
        var tasks: [String: BoardTask] = [:]
        var pending = PendingInbox(cards: [], gates: [])
        var projects: [Project] = []
    }

    private let client: any MacClient
    private let store: Store
    private let mac: String

    private var cursor: String?
    private var tasks: [String: BoardTask] = [:]
    /// The same as the Mac sent them, which is how they are kept.
    private var rows: [String: JSONValue] = [:]

    init(client: any MacClient, store: Store, mac: String) {
        self.client = client
        self.store = store
        self.mac = mac
    }

    /// What the phone kept, to show until the Mac answers.
    func kept() async -> Lists {
        var lists = Lists()
        if let json = await kept(.tasks) {
            try? take(json)
            lists.tasks = tasks
        }
        if let json = await kept(.inbox), let pending = try? PendingInbox(json: json) { lists.pending = pending }
        if let json = await kept(.projects), let projects = try? Project.list(json: json) { lists.projects = projects }
        return lists
    }

    private func kept(_ name: Store.Snapshot) async -> JSONValue? {
        guard let body = try? await store.snapshot(name, of: mac) else { return nil }
        return try? JSONValue(content: String(decoding: body, as: UTF8.self))
    }

    func readTasks() async throws -> [String: BoardTask] {
        // A cursor holds only characters that need no escape in a query.
        let query = cursor.map { "delta=1&archived=exclude&since=\($0)" } ?? "delta=1&archived=exclude"
        try take(try await client.call(.get("/tasks", query: query)).json())
        return tasks
    }

    private func take(_ json: JSONValue) throws {
        let delta = try TaskDelta(json: json)
        tasks = delta.applied(to: tasks)
        if delta.snapshot { rows = [:] }
        for row in json["tasks"]?.arrayValue ?? [] {
            if let id = row["id"]?.stringValue { rows[id] = row }
        }
        for id in delta.removedIds { rows[id] = nil }
        // The next start of the app asks only for what changes after the cursor.
        for change in json["decorations"]?.objectValue?.entries ?? [] {
            guard var row = rows[change.key]?.objectValue else { continue }
            let counts = change.value
            if let pending = counts["pendingInteractions"] { row["pendingInteractionCount"] = pending }
            for name in ["runningSubagents", "stalledSince"] { if let value = counts[name] { row[name] = value } }
            rows[change.key] = .object(row)
        }
        cursor = delta.unreadable > 0 && !delta.snapshot ? nil : delta.cursor
    }

    func readPending() async throws -> PendingInbox {
        let response = try await client.call(.get("/interactions/pending"))
        let pending = try PendingInbox(json: try response.json())
        try? await store.save(response.body, as: .inbox, of: mac)
        return pending
    }

    func readProjects() async throws -> [Project] {
        let response = try await client.call(.get("/crews"))
        let projects = try Project.list(json: try response.json())
        try? await store.save(response.body, as: .projects, of: mac)
        return projects
    }

    /// Keeps the board as it is now. Not after each change: it is written whole.
    func keepTasks() async {
        guard let cursor else { return }
        let board: JSONValue = ["cursor": .string(cursor), "snapshot": true, "tasks": .array(Array(rows.values)), "removedIds": [], "decorations": [:]]
        guard let body = try? board.canonicalBytes() else { return }
        try? await store.save(body, as: .tasks, of: mac)
    }
}
