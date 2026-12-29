import AgetorCrypto
import AgetorModels
import AgetorSession
import Observation

/// What is set up on a Mac besides its projects, and what a form there can choose from. Read when a form or a list of it opens.
@MainActor @Observable public final class Library {
    public private(set) var options: LaunchOptions?
    public private(set) var pipelines: [SavedPipeline] = []
    public private(set) var agents: [SavedAgent] = []
    /// The folders that Agetor knows there.
    public private(set) var folders: [KnownFolder] = []
    /// All of it was read once.
    public private(set) var isRead = false
    public private(set) var problem: Problem?

    @ObservationIgnored private unowned let mac: MacModel
    @ObservationIgnored private var reading: Task<Void, Never>?

    init(_ mac: MacModel) { self.mac = mac }

    public func pipeline(_ id: String) -> SavedPipeline? { pipelines.first { $0.id == id } }
    public func agent(_ id: String) -> SavedAgent? { agents.first { $0.id == id } }

    /// Reads all of it. Whoever asks meanwhile waits for the same.
    public func read() async {
        if let reading { return await reading.value }
        let task = Task {
            let client = mac.client
            do {
                async let options = client.call(.get("/launch-options"))
                async let pipelines = client.call(.get("/pipelines"))
                async let agents = client.call(.get("/agent-profiles"))
                async let folders = client.call(.get("/projects"))
                self.options = try LaunchOptions(json: try await options.json())
                self.pipelines = try SavedPipeline.list(json: try await pipelines.json()).sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
                self.agents = try SavedAgent.list(json: try await agents.json()).sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
                self.folders = try KnownFolder.list(json: try await folders.json()).sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
                isRead = true
                problem = nil
            } catch {
                problem = Problem(error)
            }
            reading = nil
        }
        reading = task
        await task.value
    }

    /// Changes something in it, with the unlock window, and reads it again.
    @discardableResult
    func change(_ request: Request) async throws(Problem) -> Response {
        let response = try await mac.send(request, content: true)
        // One that was under way may have started before the change.
        if let reading { await reading.value }
        await read()
        return response
    }

    // MARK: Harnesses

    public func turn(_ harness: LaunchHarness, on: Bool) async throws(Problem) {
        try await change(.change(.patch, "/harnesses/\(harness.id)", body: ["enabled": .bool(on)]))
    }

    /// Only one that the user added: a built-in one keeps its name.
    public func rename(_ harness: LaunchHarness, to name: String) async throws(Problem) {
        try await change(.change(.patch, "/harnesses/\(harness.id)", body: ["label": .string(name.trimmingCharacters(in: .whitespacesAndNewlines))]))
    }

    /// Whether fx loads the MCP servers of its own profile.
    public func loadServers(_ harness: LaunchHarness, _ on: Bool) async throws(Problem) {
        try await change(.change(.patch, "/harnesses/\(harness.id)", body: ["profileMcpServers": .bool(on)]))
    }

    /// The account that a new task starts with.
    public func prefer(_ harness: LaunchHarness) async throws(Problem) {
        try await change(.change(.put, "/preferences/defaultHarness", body: ["value": .string(harness.id)]))
    }

    /// Whether a new project starts with its orchestrator.
    public func startProjectsWithLead(_ on: Bool) async throws(Problem) {
        try await change(.change(.put, "/preferences/newProjectOrchestrator", body: ["value": .string(on ? "on" : "off")]))
    }

    // MARK: Pipelines and Agents

    public func delete(_ pipeline: SavedPipeline) async throws(Problem) { try await change(.change(.delete, "/pipelines/\(pipeline.id)")) }
    public func delete(_ agent: SavedAgent) async throws(Problem) { try await change(.change(.delete, "/agent-profiles/\(agent.id)")) }

    /// The folders in a folder of the Mac. Nil is the user's own.
    public func browse(_ path: String?) async throws(Problem) -> FolderListing {
        do {
            return try FolderListing(json: try await mac.client.call(.get("/projects/browse", query: path.map { "path=\($0.escapedForQuery)" })).json())
        } catch { throw Problem(error) }
    }

    /// Lets Agetor know a folder there.
    public func add(folder path: String) async throws(Problem) { try await change(.change(.post, "/projects", body: ["path": .string(path)])) }

    /// The branches of a repository, to start a task from.
    public func branches(of path: String) async -> [String] {
        guard let json = try? await mac.client.call(.get("/projects/branches", query: "path=\(path.escapedForQuery)")).json() else { return [] }
        let items = json.arrayValue ?? json["branches"]?.arrayValue ?? []
        return items.compactMap { $0.stringValue ?? $0["name"]?.stringValue }
    }
}
