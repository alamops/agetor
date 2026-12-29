import AgetorCrypto
import AgetorModels
import AgetorSession
import Foundation
import Observation

/// The settings of a project, or those of a new one.
@MainActor @Observable public final class ProjectForm {
    /// Nil for a new project.
    public let id: String?
    /// What the user sees and changes.
    public var setup: ProjectSetup
    public private(set) var isRead: Bool
    public private(set) var isSending = false
    public private(set) var problem: Problem?
    /// The project was deleted.
    public private(set) var isDeleted = false

    public let mac: MacModel
    /// What the Mac had when it was read.
    private var saved: ProjectSetup
    @ObservationIgnored private var once = Once()

    public init(_ id: String?, on mac: MacModel) {
        self.id = id
        self.mac = mac
        isRead = id == nil
        let empty = Self.empty(leadOff: false)
        (saved, setup) = (empty, empty)
    }

    static func empty(leadOff: Bool) -> ProjectSetup {
        ProjectSetup(
            id: "", name: "", instructions: "", folders: [], skills: [], pipelines: [], agents: [], notes: [], leadOff: leadOff, autonomy: .propose, customPipelines: .ask,
            git: [], follow: "", followChoices: [], outside: [], updatedAt: 0)
    }

    /// The project that keeps the tasks of no other one. It has its name for good.
    public static let earlierTasks = "earlier-tasks"
    public var isEarlierTasks: Bool { id == Self.earlierTasks }

    public func load() async {
        async let library: Void = mac.library.read()
        do {
            if let id {
                let fresh = try await read(id)
                // What the user has typed stays when the Mac is asked again.
                if !isChanged { setup = fresh }
                saved = fresh
                isRead = true
            }
            problem = nil
        } catch { problem = Problem(error) }
        await library
        if id == nil, !isChanged, let options = mac.library.options {
            saved = Self.empty(leadOff: !options.newProjectsHaveLead)
            setup = saved
        }
    }

    private func read(_ id: String) async throws -> ProjectSetup { try ProjectSetup(json: try await mac.client.call(.get("/crews/\(id)")).json()) }

    /// Each setting as a change names it (`CrewPatch` in `src/shared/crew.ts`).
    private static func fields(_ setup: ProjectSetup) -> JSONObject {
        func count(_ value: Int64?) -> JSONValue { value.map { JSONValue($0) } ?? .null }
        var git: JSONObject = [:]
        for grant in setup.git { git[grant.id] = .string(grant.level) }
        return [
            "name": .string(setup.name.trimmingCharacters(in: .whitespacesAndNewlines)), "instructions": .string(setup.instructions),
            "folders": .array(setup.folders.map { ["path": .string($0.path), "base": JSONValue($0.base)] }),
            "skills": .array(setup.skills.map { .string($0) }),
            "pipelines": .array(
                setup.pipelines.map { ["pipelineId": .string($0.pipelineId), "purpose": JSONValue($0.purpose), "leadReviews": .bool($0.leadReviews)] }),
            "agents": .array(setup.agents.map { ["profileId": .string($0.profileId), "purpose": JSONValue($0.purpose)] }),
            "leadOff": .bool(setup.leadOff), "autonomy": .string(setup.autonomy.rawValue), "customPipelines": .string(setup.customPipelines.rawValue),
            "maxParallel": count(setup.maxParallel), "maxStarts": count(setup.maxStarts), "maxRetries": count(setup.maxRetries),
            "maxAgents": count(setup.maxAgents), "maxRounds": count(setup.maxRounds), "quotaReserve": count(setup.quotaReserve), "git": .object(git),
            "follow": .string(setup.follow),
        ]
    }

    private var changes: JSONObject {
        let before = Self.fields(saved)
        var changes: JSONObject = [:]
        for field in Self.fields(setup).entries where before[field.key] != field.value { changes[field.key] = field.value }
        return changes
    }

    public var isChanged: Bool { changes.count > 0 }
    public var canSave: Bool {
        isRead && !isSending && mac.isConnected && isChanged && !setup.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Saves what changed, and gives the project's id. Nil when that failed: then `problem` says why.
    public func save() async -> String? {
        guard canSave else { return nil }
        return await send { () throws(Problem) in
            guard let id else {
                // What the user left as it was, the Mac fills in.
                let response = try await mac.send(once.again(.change(.post, "/crews", body: .object(changes))), content: true)
                guard let made = (try? response.json())?["id"]?.stringValue else { throw .unexpected }
                return made
            }
            try await checkNobodyElseChanged(id)
            try await mac.send(once.again(.change(.patch, "/crews/\(id)", body: .object(changes))), content: true)
            if let fresh = try? await read(id) { (saved, setup) = (fresh, fresh) } else { saved = setup }
            return id
        }
    }

    /// A list is saved whole. One that somebody changed on the Mac since it was read must not lose that.
    private func checkNobodyElseChanged(_ id: String) async throws(Problem) {
        do {
            let fresh = Self.fields(try await read(id))
            let before = Self.fields(saved)
            guard changes.keys.allSatisfy({ fresh[$0] == before[$0] }) else {
                throw Problem.changedMeanwhile
            }
        } catch { throw Problem(error) }
    }

    private func send(_ work: () async throws(Problem) -> String?) async -> String? {
        isSending = true
        problem = nil
        defer {
            isSending = false
            mac.changed()
        }
        do throws(Problem) {
            let id = try await work()
            once.settle()
            return id
        } catch {
            once.settle(error)
            problem = error.text == nil ? nil : error
            return nil
        }
    }

    // MARK: What is saved at once

    private func change(_ request: Request) async {
        guard let id else { return }
        _ = await send { () throws(Problem) in
            try await mac.send(request, content: true)
            if let fresh = try? await read(id) {
                (saved.notes, setup.notes) = (fresh.notes, fresh.notes)
                (saved.archivedAt, setup.archivedAt) = (fresh.archivedAt, fresh.archivedAt)
            }
            return id
        }
    }

    /// Writes a note for the orchestrator and its tasks: a new one, or other words for one that is there.
    public func save(note id: String?, _ text: String) async {
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let project = self.id, !words.isEmpty else { return }
        await change(.change(.put, "/crews/\(project)/notes/\(id ?? UUID().uuidString.lowercased())", body: ["text": .string(words)]))
    }

    public func delete(_ note: ProjectNote) async {
        guard let id else { return }
        await change(.change(.delete, "/crews/\(id)/notes/\(note.id)"))
    }

    public func archive(_ on: Bool) async {
        guard let id else { return }
        await change(.change(.patch, "/crews/\(id)", body: ["archived": .bool(on)]))
    }

    /// Its tasks stay, under Earlier tasks.
    public func delete() async {
        guard let id else { return }
        let done = await send { () throws(Problem) in
            try await mac.send(.change(.delete, "/crews/\(id)"), content: true)
            return id
        }
        isDeleted = done != nil
    }
}

extension MacModel {
    /// The task that is the chat of a project's orchestrator.
    public func lead(of project: String) -> BoardTask? { tasks.values.first { $0.crewLeadOf == project } }

    /// Opens the chat of a project's orchestrator, which is made the first time, and gives its task. `with`: who leads from now on.
    public func openLead(of project: String, with launch: Launch? = nil) async throws(Problem) -> String {
        var body: JSONObject = [:]
        for name in ["agent", "model", "effort"] { if let value = launch?.fields[name], !value.isNull { body[name] = value } }
        let response = try await send(.change(.post, "/crews/\(project)/lead", body: .object(body)), content: launch != nil)
        guard let id = (try? response.json())?["id"]?.stringValue else { throw .unexpected }
        changed()
        return id
    }
}
