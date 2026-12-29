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
    /// What the user wrote into notes and did not save yet, by the note's id. A new one has "".
    public var notes: [String: String] = [:]
    /// The id that a new note gets, the same one when it is sent again.
    @ObservationIgnored private var newNote = UUID().uuidString.lowercased()
    /// Who should lead from now on, when the user is choosing.
    public var leader: Launch?

    public init(_ id: String?, on mac: MacModel) {
        self.id = id
        self.mac = mac
        isRead = id == nil
        let empty = Self.empty
        (saved, setup) = (empty, empty)
    }

    /// A new project as the Mac makes it when a form says nothing else.
    private static var empty: ProjectSetup {
        ProjectSetup(
            id: "", name: "", instructions: "", folders: [], skills: [], pipelines: [], agents: [], notes: [], leadOff: false, autonomy: .run, customPipelines: .allowed,
            git: [], follow: "", followChoices: [], outside: [], updatedAt: 0)
    }

    /// The project that keeps the tasks of no other one. It has its name for good.
    public static let earlierTasks = "earlier-tasks"
    public var isEarlierTasks: Bool { id == Self.earlierTasks }

    public func load() async {
        async let library: Void = mac.library.read()
        do {
            if let id {
                take(try await read(id))
                isRead = true
            }
            problem = nil
        } catch { problem = Problem(error) }
        await library
        // What Settings on the Mac says of a new project, unless the user was faster.
        if id == nil, setup.leadOff == saved.leadOff, let options = mac.library.options {
            saved.leadOff = !options.newProjectsHaveLead
            setup.leadOff = saved.leadOff
        }
    }

    /// Takes what the Mac has now. A field that the user changed keeps their value, and what it was when they changed it, so that a change
    /// of somebody else's to the same field still shows when they save.
    private func take(_ fresh: ProjectSetup) {
        var (before, now) = (fresh, fresh)
        func keep<Value: Equatable>(_ field: WritableKeyPath<ProjectSetup, Value>) {
            guard setup[keyPath: field] != saved[keyPath: field] else { return }
            before[keyPath: field] = saved[keyPath: field]
            now[keyPath: field] = setup[keyPath: field]
        }
        if isRead {
            keep(\.name)
            keep(\.instructions)
            keep(\.folders)
            keep(\.skills)
            keep(\.pipelines)
            keep(\.agents)
            keep(\.leadOff)
            keep(\.autonomy)
            keep(\.customPipelines)
            keep(\.maxParallel)
            keep(\.maxStarts)
            keep(\.maxRetries)
            keep(\.maxAgents)
            keep(\.maxRounds)
            keep(\.quotaReserve)
            keep(\.git)
            keep(\.follow)
        }
        (saved, setup) = (before, now)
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
    /// The same, with what stands in its other screens.
    public var isUnsaved: Bool { isChanged || leader != nil || notes.contains { $0.value != text(ofNote: $0.key) } }
    public func text(ofNote id: String) -> String { setup.notes.first { $0.id == id }?.text ?? "" }
    public var canSave: Bool {
        isRead && !isSending && mac.isConnected && isChanged && !setup.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Saves what changed, and gives the project's id. Nil when that failed: then `problem` says why.
    public func save() async -> String? {
        guard canSave else { return nil }
        return await send { () throws(Problem) in
            guard let id else {
                // What decides how its tasks start is sent as the user saw it, changed or not.
                var body = changes
                let all = Self.fields(setup)
                for name in ["leadOff", "autonomy", "customPipelines"] { body[name] = all[name] }
                let response = try await mac.send(once.again(.change(.post, "/crews", body: .object(body))), content: true)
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
            // It may be there already, from a save whose answer was lost.
            guard changes.entries.allSatisfy({ fresh[$0.key] == before[$0.key] || fresh[$0.key] == $0.value }) else {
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

    private func change(_ request: Request) async -> Bool {
        guard let id else { return false }
        return await send { () throws(Problem) in
            try await mac.send(once.again(request), content: true)
            if let fresh = try? await read(id) {
                (saved.notes, setup.notes) = (fresh.notes, fresh.notes)
                (saved.archivedAt, setup.archivedAt) = (fresh.archivedAt, fresh.archivedAt)
            }
            return id
        } != nil
    }

    /// Writes the note for the orchestrator and its tasks: a new one, or other words for one that is there. False when it was not saved.
    public func save(note id: String?) async -> Bool {
        let words = (notes[id ?? ""] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard let project = self.id, !words.isEmpty else { return false }
        guard await change(.change(.put, "/crews/\(project)/notes/\(id ?? newNote)", body: ["text": .string(words)])) else { return false }
        notes[id ?? ""] = nil
        if id == nil { newNote = UUID().uuidString.lowercased() }
        return true
    }

    public func delete(_ note: ProjectNote) async -> Bool {
        guard let id, await change(.change(.delete, "/crews/\(id)/notes/\(note.id)")) else { return false }
        notes[note.id] = nil
        return true
    }

    public func archive(_ on: Bool) async -> Bool {
        guard let id else { return false }
        return await change(.change(.patch, "/crews/\(id)", body: ["archived": .bool(on)]))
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
    /// Stops all that works in a project, until the user writes to its orchestrator again.
    public func stop(project: Project) async throws(Problem) { try await send(.change(.post, "/crews/\(project.id)/stop")) }

    /// The projects that a new task may be made in. Earlier tasks takes any folder of the Mac, which is a setting.
    public func takesTasks(_ project: Project) -> Bool {
        project.archivedAt == nil && !project.folders.isEmpty && (project.id != ProjectForm.earlierTasks || may(.configure))
    }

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
