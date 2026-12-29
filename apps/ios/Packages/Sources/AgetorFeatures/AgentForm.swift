import AgetorCrypto
import AgetorModels
import AgetorSession
import Foundation
import Observation

/// An Agent: an account and a model with instructions of their own, by a name.
@MainActor @Observable public final class AgentForm {
    /// Nil for a new one.
    public let agent: SavedAgent?
    public var name = ""
    public var purpose = ""
    public var instructions = ""
    public var skills: [String] = []
    public var browserOff = false
    public var launch: Launch?
    public private(set) var isSending = false
    public private(set) var problem: Problem?

    public let mac: MacModel
    @ObservationIgnored private var once = Once()

    /// What it was when it was opened.
    @ObservationIgnored private var before: JSONValue = .null

    public init(_ agent: SavedAgent?, on mac: MacModel) {
        self.agent = agent
        self.mac = mac
        defer { before = body }
        guard let agent else { return }
        (name, purpose, instructions, skills) = (agent.name, agent.purpose ?? "", agent.instructions, agent.skills)
        browserOff = agent.browserOff ?? false
        launch = Launch(of: agent)
    }

    public func load() async {
        await mac.library.read()
        problem = mac.library.problem
        guard launch == nil else { return }
        let wasChanged = isChanged
        launch = mac.library.options.flatMap { Launch($0) }
        if !wasChanged { before = body }
    }

    private var trimmed: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    public var canSave: Bool { !trimmed.isEmpty && launch != nil && !isSending && mac.isConnected }

    public var isChanged: Bool { body != before }

    private var body: JSONValue {
        var body: JSONObject = [
            "name": .string(trimmed), "purpose": .string(purpose), "instructions": .string(instructions), "skills": .array(skills.map { .string($0) }),
            "browserOff": .bool(browserOff),
        ]
        for field in launch?.fields.entries ?? [] { body[field.key == "agent" ? "harness" : field.key] = field.value }
        return .object(body)
    }

    public func save() async -> Bool {
        guard canSave else { return false }
        isSending = true
        problem = nil
        defer { isSending = false }
        do throws(Problem) {
            if let agent {
                try await checkUnchanged(agent)
                try await mac.library.change(once.again(.change(.patch, "/agent-profiles/\(agent.id)", body: body)))
            } else {
                try await mac.library.change(once.again(.change(.post, "/agent-profiles", body: body)))
            }
            once.settle()
            return true
        } catch {
            once.settle(error)
            problem = error.text == nil ? nil : error
            return false
        }
    }

    /// All of it is saved, so what somebody wrote on the Mac meanwhile must not be lost.
    private func checkUnchanged(_ agent: SavedAgent) async throws(Problem) {
        do {
            let fresh = try SavedAgent(json: try await mac.client.call(.get("/agent-profiles/\(agent.id)")).json())
            // It may be there already, from a save whose answer was lost.
            guard fresh.updatedAt == agent.updatedAt || AgentForm(fresh, on: mac).body == body else { throw Problem.changedMeanwhile }
        } catch { throw Problem(error) }
    }
}

extension Problem {
    static let changedMeanwhile = Problem.refused(
        code: "", message: "it was changed on your computer meanwhile. Close this, open it again, and make your change once more")
}
