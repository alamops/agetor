import AgetorCrypto
import AgetorModels
import AgetorSession
import Foundation
import Observation

/// A new task, or the words and the agent of one that is there.
@MainActor @Observable public final class TaskForm {
    public enum Runner: Sendable, Hashable {
        /// An account with its model, chosen here.
        case account
        case agent(String)
        case pipeline(String)
    }

    /// The task that is changed. Nil for a new one.
    public let task: BoardTask?
    public var title = ""
    public var prompt = ""
    public var type = TaskType.task
    /// The project it belongs to.
    public var project: String? {
        didSet {
            guard project != oldValue else { return }
            setup = nil
            Task { await readProject() }
        }
    }
    /// The folders of the project that it works on.
    public var folders: Set<String> = []
    /// The branch it starts from, by folder. Without one it is the project's, or what is checked out.
    public var bases: [String: String] = [:]
    /// Whether it gets a copy of the code and a branch of its own.
    public var hasCopy = true
    public var runner = Runner.account
    public var launch: Launch?
    /// Whether a new one runs as soon as it is saved.
    public var startsNow = true

    public private(set) var setup: ProjectSetup?
    public private(set) var branches: [String: [String]] = [:]
    public private(set) var isSending = false
    public private(set) var problem: Problem?

    public let mac: MacModel
    @ObservationIgnored private var once = Once()

    public init(on mac: MacModel, project: String? = nil, editing task: BoardTask? = nil) {
        self.mac = mac
        self.task = task
        self.project = task?.crewId ?? project
        if let task {
            (title, prompt, type, launch) = (task.title, task.prompt, task.taskType, Launch(of: task))
        }
    }

    public var projects: [Project] {
        mac.projects.filter(mac.takesTasks).sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    public func load() async {
        await mac.library.read()
        problem = mac.library.problem
        launch = launch ?? mac.library.options.flatMap { Launch($0) }
        if project == nil, projects.count == 1 { project = projects[0].id }
        await readProject()
    }

    /// Reads the folders and the rest of the project that was chosen, again when that failed.
    public func readProject() async {
        guard task == nil, let project, setup?.id != project else { return }
        problem = nil
        do {
            let setup = try ProjectSetup(json: try await mac.client.call(.get("/crews/\(project)")).json())
            guard self.project == project else { return }
            self.setup = setup
            // One folder is chosen for the user, and of many none is.
            folders = setup.folders.count == 1 ? [setup.folders[0].path] : folders.intersection(setup.folders.map(\.path))
            // A project with pipelines or Agents was set up to use them, and what it doesn't have can't be chosen.
            switch runner {
            case .agent(let id) where !agents.contains { $0.id == id }: runner = .account
            case .pipeline(let id) where !pipelines.contains { $0.id == id }: runner = .account
            default: break
            }
        } catch { if self.project == project { problem = Problem(error) } }
    }

    /// The project's own first.
    public var agents: [SavedAgent] { sorted(mac.library.agents, setup?.agents.map(\.profileId) ?? []) }
    public var pipelines: [SavedPipeline] { sorted(mac.library.pipelines, setup?.pipelines.map(\.pipelineId) ?? []) }

    private func sorted<T: Identifiable>(_ items: [T], _ chosen: [String]) -> [T] where T.ID == String {
        items.filter { chosen.contains($0.id) } + items.filter { !chosen.contains($0.id) }
    }

    public func readBranches(of folder: String) async {
        guard branches[folder] == nil, mac.offers("GET /projects/branches") else { return }
        branches[folder] = await mac.library.branches(of: folder)
    }

    /// The Mac's own app changes nothing of a task then either.
    public var isWorking: Bool { [.running, .blocked].contains(task.flatMap { mac.tasks[$0.id] ?? $0 }?.column) }

    /// Another account takes over that has not seen the conversation: only those of one stack share it.
    public var losesConversation: Bool {
        guard let task, task.runId != nil, let launch, launch.harness != task.agent else { return false }
        let stack = mac.library.options?.harness(launch.harness)?.stack
        return stack == nil || stack != mac.library.options?.harness(task.agent)?.stack
    }

    private var words: String { prompt.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// What the user called it, or the start of what it should do.
    private var name: String {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard title.isEmpty else { return title }
        let line = words.split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
        return line.count > 80 ? "\(line.prefix(79))…" : line
    }

    /// What is missing, or nil.
    public var obstacle: String? {
        if isWorking { return "It works now, or waits for your answer. You can change this when its turn has ended." }
        if words.isEmpty { return "Say what it should do." }
        guard task == nil else { return title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Give it a title." : nil }
        if project == nil { return projects.isEmpty ? "Make a project with a folder first." : "Choose a project." }
        if setup?.id != project { return problem == nil ? "Reading the project from your computer." : "The project could not be read." }
        if folders.isEmpty { return "Choose a folder." }
        if runner == .account, launch == nil { return "No coding agent is turned on." }
        return nil
    }

    /// The user would lose something by closing it.
    public var isChanged: Bool { task.map { changes(of: $0).count > 0 } ?? (!words.isEmpty || !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) }
    public var canSave: Bool { obstacle == nil && !isSending && mac.isConnected }

    private var newTask: JSONValue {
        var body: JSONObject = [
            "title": .string(name), "prompt": .string(words), "promptTyped": true, "crewId": JSONValue(project), "taskType": .string(type.rawValue),
            "isolation": hasCopy ? "worktree" : "none",
            "repositories": .array(
                (setup?.folders.map(\.path) ?? []).filter(folders.contains).map { path in
                    var folder: JSONObject = ["path": .string(path)]
                    if hasCopy, let base = bases[path], !base.isEmpty { folder["baseRef"] = .string(base) }
                    return .object(folder)
                }),
        ]
        switch runner {
        case .account: for field in launch?.fields.entries ?? [] { body[field.key] = field.value }
        case .agent(let id): body["agentProfileId"] = .string(id)
        case .pipeline(let id): body["pipelineId"] = .string(id)
        }
        return .object(body)
    }

    /// Only what the user changed: the Mac may have changed the rest meanwhile.
    private func changes(of task: BoardTask) -> JSONObject {
        var body: JSONObject = [:]
        if name != task.title { body["title"] = .string(name) }
        if words != task.prompt.trimmingCharacters(in: .whitespacesAndNewlines) {
            body["prompt"] = .string(words)
            body["promptTyped"] = true
        }
        if type != task.taskType { body["taskType"] = .string(type.rawValue) }
        if let launch, launch != Launch(of: task) {
            let before = Launch(of: task).fields
            // The Mac gives a task of another kind that kind's own model and mode, except for what is named here.
            func kind(_ harness: String) -> String { mac.library.options?.harness(harness)?.kind ?? harness }
            let isOther = kind(launch.harness) != kind(task.agent)
            for field in launch.fields.entries where isOther || before[field.key] != field.value { body[field.key] = field.value }
        }
        return body
    }

    /// Saves it, and gives its id. Nil when that failed: then `problem` says why.
    public func save() async -> String? {
        guard canSave else { return nil }
        isSending = true
        problem = nil
        defer { isSending = false }
        do throws(Problem) {
            if let task {
                let body = changes(of: task)
                if body.count > 0 { try await checkNobodyElseChanged(task, body) }
                if body.count > 0 { try await mac.send(once.again(.change(.patch, "/tasks/\(task.id)", body: .object(body))), content: true) }
                once.settle()
                mac.changed()
                return task.id
            }
            let response = try await mac.send(once.again(.change(.post, "/tasks", body: newTask)), content: true)
            once.settle()
            mac.changed()
            guard let id = (try? response.json())?["id"]?.stringValue else { throw .unexpected }
            return id
        } catch {
            once.settle(error)
            problem = error.text == nil ? nil : error
            return nil
        }
    }

    /// Other words that were written on the Mac meanwhile must not be lost.
    private func checkNobodyElseChanged(_ task: BoardTask, _ changes: JSONObject) async throws(Problem) {
        func fields(_ task: BoardTask) -> JSONObject {
            var fields = Launch(of: task).fields
            fields["title"] = .string(task.title)
            fields["prompt"] = .string(task.prompt)
            fields["taskType"] = .string(task.taskType.rawValue)
            return fields
        }
        do {
            let now = try BoardTask(json: try await mac.client.call(.get("/tasks/\(task.id)")).json())
            // Another account would end what has just started.
            guard ![.running, .blocked].contains(now.column) else { throw Problem.changedMeanwhile }
            let (before, fresh) = (fields(task), fields(now))
            // It may be there already, from a save whose answer was lost.
            guard changes.entries.allSatisfy({ $0.key == "promptTyped" || fresh[$0.key] == before[$0.key] || fresh[$0.key] == $0.value }) else { throw Problem.changedMeanwhile }
        } catch { throw Problem(error) }
    }
}
